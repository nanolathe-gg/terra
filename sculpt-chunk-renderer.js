import {materialReliefBound} from './sculpt-materials.js';
import {terrainAllocation,TerrainMemoryError} from './sculpt-memory.js';
import {rockWeatherBytes} from './sculpt-rock-weather.js';
// Card D: a bounded working set for the existing terrain shader. Materials
// belong to this renderer once; callers own the LRU of copied output images.
import {TerrainRenderer,INPUT_TEXTURES,SURFACE_RECORD_BYTES} from './sculpt-renderer.js';
import {columnRows} from './sculpt-column.js';
import {PLANT_REACH,surfaceLookReach} from './sculpt-material-model.js';
import {feedPasses, feedUniform} from './sculpt-gpu-fields.js';
import {worldUniformDelta,PER_CHUNK_UNIFORMS} from './sculpt-gates.js';
import {MASK_KEYS} from './sculpt-scene.js';

const MB=1024*1024;
const clamp=(n,a,b)=>Math.max(a,Math.min(b,n));
// An input set's size is its tile's exact lattice, which follows the tile's size (a final tile, a preview block, a strip beside an edit)
// and how near the map's edge it lies, and rounds a cell either way with its place. So the sets piled up as the view moved (42 of them,
// 573 MiB, after one pass over a 16x16 map), and they hold capacity, never content. Keep the newest three: a view draws at up to three
// levels at once (coarse preview, draft, final). Three is a choice from that, not a measured best.
const INPUT_SETS=3;
const mipBytes=(w,h,layers,levels,bytes)=>{let total=0;for(let i=0;i<levels;i++)total+=Math.max(1,w>>i)*Math.max(1,h>>i)*layers*bytes;return total;};

// The relief fields stop at 2x: their memory grows with the square of the level, and 4x's grain is drawn, not baked.
const fieldLevel=scale=>Math.max(scale,.5);
const fieldDimension=(size,scale=1)=>Math.ceil(size/fieldLevel(scale))+1;
// Every level samples one global field lattice. A rectangle's apron may start
// between coarse samples; rounding outward keeps neighboring blocks in phase.
export function alignedFieldRegion(region,scale=1){
  const step=fieldLevel(scale),x=Math.floor(region.fieldsX/step)*step,y=Math.floor(region.fieldsY/step)*step;
  const endX=Math.ceil((region.fieldsX+region.fieldsWidth-1)/step)*step,endY=Math.ceil((region.fieldsY+region.fieldsHeight-1)/step)*step;
  const width=endX-x+1,height=endY-y+1;
  return x===region.fieldsX&&y===region.fieldsY&&width===region.fieldsWidth&&height===region.fieldsHeight?region:{...region,fieldsX:x,fieldsY:y,fieldsWidth:width,fieldsHeight:height};
}
// The field window's own inputs beyond the window (requiredRegion).
const inputReach=reach=>Math.max(reach.bake,reach.direct-reach.draw,reach.far-reach.draw,reach.look-reach.draw,5);
const ROCK_WORKING=['owned','final','source','rim','key'];
const COLOR_INPUT_PACK=`
@group(0) @binding(0) var masks:texture_2d_array<f32>;
@group(0) @binding(1) var<storage,read_write> packed:array<u32>;
@group(0) @binding(2) var<uniform> band:vec4u;
@group(0) @binding(3) var grids:texture_2d_array<f32>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
  let size=textureDimensions(masks);if(id.x>=size.x||id.y>=band.y){return;}
  let p=vec2i(vec2u(id.x,id.y+band.x));let stride=((size.x+63u)/64u)*64u;let plane=stride*band.y;let i=id.y*stride+id.x;
  let a=textureLoad(masks,p,0,0);let b=textureLoad(masks,p,1,0);let c=textureLoad(masks,p,2,0);
  let d=textureLoad(masks,p,3,0);let e=textureLoad(masks,p,4,0);let f=textureLoad(masks,p,5,0);
  packed[i]=pack4x8snorm(a);packed[plane+i]=pack4x8snorm(vec4f(b.g,c.b,d.a,e.r));// The rock id (0 to 16) moved into SNORM's range; the ground id (0 to 16) rides in the fall layer's spare channel.
  let rockId=(round(f.r*127.0)-127.0)/127.0;let groundId=round(f.g*127.0)/255.0;
  packed[2u*plane+i]=pack4x8snorm(vec4f(e.gba,rockId));
  let weather=textureLoad(grids,p,0,0);let material=textureLoad(grids,p,1,0);let time=textureLoad(grids,p,2,0);let fall=textureLoad(grids,p,3,0);
  // The fall layer's remaining channel carries the physical shore slab mask.
  packed[3u*plane+i]=pack4x8unorm(vec4f(weather.rg,time.rg));packed[4u*plane+i]=pack4x8unorm(material);packed[5u*plane+i]=pack4x8unorm(vec4f(fall.rg,groundId,f.b));
}`;

// Scissor cached native F work in raster pixels, retaining helper invocations
// in the unchanged full-sized target. Resampled images keep their filter apron.
export function colorScissor(tile,view){
  const full=[0,0,tile.width,tile.height],r=tile.rect;
  if(!view||!r||tile.width!==tile.outWidth||tile.height!==tile.outHeight||r.width/tile.width*(view.scale??1)<1||r.height/tile.height*(view.scale??1)<1)return full;
  const sx=tile.width/r.width,sy=tile.height/r.height,x=Math.max(0,Math.min(tile.width,Math.floor((view.x-r.x)*sx))),y=Math.max(0,Math.min(tile.height,Math.floor((view.y-r.y)*sy))),right=Math.max(x,Math.min(tile.width,Math.ceil((view.x+view.width-r.x)*sx))),bottom=Math.max(y,Math.min(tile.height,Math.ceil((view.y+view.height-r.y)*sy)));
  return [x,y,right-x,bottom-y];
}

export class ChunkTerrainRenderer extends TerrainRenderer {
  static async create(canvas,config) {
    const self=new ChunkTerrainRenderer(canvas,config);
    try { await self.initialize(); return self; }
    catch(error) { self.dispose(); throw error; }
  }
  constructor(canvas,config) {
    canvas.width=1;canvas.height=1;
    super(canvas,config);
    this.resources=new Map();this.inputSets=new Map();this.levelSets=new Map();this.workingTick=0;this.activeInput=this.activeLevel=null;
    this.budgetBytes=config.gpuBudgetBytes??(config.gpuBudgetMB??512)*MB;this.reservedBytes=config.gpuReservedBytes??0;
    this.peakBytes=0;this.peakBudgetedBytes=0;this.peakCPUBytes=0;this.evictions=0;
    this.colorTiles=new Set();this.colorTargets=new Map();this.colorReruns=0;
    this._busy=false;this.disposed=false;this.outputBytes=0;this.cpuWorkingBytes=0;
  }
  async initialize() {
    await super.initialize();
    this.track(this.uniformBuffer,'uniforms',this.layout.size,'shared');
    this.track(this.looseBuffer,'loose mask',this.looseBuffer.size,'loose');
    const d=this.device;
    this.colorMaskLayout=d.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:'float',viewDimension:'2d-array'}},{binding:1,visibility:GPUShaderStage.COMPUTE,buffer:{type:'storage'}},{binding:2,visibility:GPUShaderStage.COMPUTE,buffer:{type:'uniform',hasDynamicOffset:true,minBindingSize:16}},{binding:3,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:'float',viewDimension:'2d-array'}}]});
    this.colorMaskPipeline=await d.createComputePipelineAsync({label:'color mask pack',layout:d.createPipelineLayout({bindGroupLayouts:[this.colorMaskLayout]}),compute:{module:d.createShaderModule({label:'color mask pack',code:COLOR_INPUT_PACK}),entryPoint:'main'}});
    this.emptyColorMasks=this.texture('empty raw color masks',1,1,Math.max(1,Math.ceil(MASK_KEYS.length/4)),'rgba8snorm',4,GPUTextureUsage.TEXTURE_BINDING,'shared');
    this.fixedBytes=[...this.resources.values()].filter(r=>r.kind==='materials'||r.kind==='shared').reduce((n,r)=>n+r.bytes,0);
    this.limit=this.device.limits.maxTextureDimension2D;
    this.setColors();this.recommendedChunkSize=this.chunkSize();
  }
  timer() { return null; }
  track(resource,label,bytes,kind) {
    if(resource)this.resources.set(resource,{label,bytes,kind});
    this.recordMemory();return resource;
  }
  release(resource) { if(!resource||!this.resources.has(resource))return;resource.destroy();this.resources.delete(resource);this.settleReleases(); }
  // Chrome's Dawn gives a destroyed texture or buffer's memory back at the device's next queue operation, not at destroy(). Released with
  // no GPU work after them (a pan that empties the color cache and leaves nothing to bake), the GPU process kept them while the editor sat
  // idle: 464 MB of a 4x4 map's color cache. onSubmittedWorkDone is such an operation and draws nothing; one follows each burst of releases.
  settleReleases() {
    if(this.releaseTimer||this.disposed)return;
    this.releaseTimer=setTimeout(()=>{this.releaseTimer=null;const queue=this.device?.queue;if(!this.disposed&&queue?.onSubmittedWorkDone)queue.onSubmittedWorkDone().catch(()=>{});},100);
  }
  get residentBytes() { let n=this.outputBytes;for(const r of this.resources.values())n+=r.bytes;return n; }
  get cpuRetainedBytes() { let bytes=this.uniformData?.byteLength??0;for(const tile of this.colorTiles??[])bytes+=tile.cpu.byteLength+tile.world.byteLength;return bytes; }
  recordMemory() {
    this.peakBytes=Math.max(this.peakBytes,this.residentBytes);
    this.peakBudgetedBytes=Math.max(this.peakBudgetedBytes,this.residentBytes+this.reservedBytes);
    this.peakCPUBytes=Math.max(this.peakCPUBytes,this.cpuRetainedBytes+this.cpuWorkingBytes);
  }
  get colorBytes(){let bytes=0;for(const tile of this.colorTiles)bytes+=tile.bytes;return bytes;}
  get busy() { return this._busy; }
  stats() {
    let nativeTiles=0,previewBlocks=0;for(const tile of this.colorTiles)if(!tile.retired){if(tile.block)previewBlocks++;else nativeTiles++;}
    const byKind={};for(const r of this.resources.values())byKind[r.kind]=(byKind[r.kind]??0)+r.bytes;
    return {residentBytes:this.residentBytes,peakBytes:this.peakBytes,budgetBytes:this.budgetBytes,outputBytes:this.outputBytes,
      retainedBytes:this.fixedBytes,workingBytes:(byKind.working??0)+(byKind.loose??0)+this.outputBytes,
      reservedBytes:this.reservedBytes,budgetedBytes:this.residentBytes+this.reservedBytes,peakBudgetedBytes:this.peakBudgetedBytes,
      cpuRetainedBytes:this.cpuRetainedBytes,cpuWorkingBytes:this.cpuWorkingBytes,cpuUploadBytes:this.cpuUploadBytes??0,cpuPeakBytes:this.peakCPUBytes,
      textureBytes:this.outputBytes+[...this.resources].filter(([r])=>'format' in r).reduce((n,[,v])=>n+v.bytes,0),
      bufferBytes:[...this.resources].filter(([r])=>!('format' in r)).reduce((n,[,v])=>n+v.bytes,0),
      colorCache:{tiles:nativeTiles+previewBlocks,nativeTiles,previewBlocks,bytes:this.colorBytes,reruns:this.colorReruns},resources:this.resources.size,byKind,workingSets:{inputs:this.inputSets.size,levels:this.levelSets.size,bytes:this.workingGroups().reduce((n,g)=>n+this.workingBytes(g.state),0)},voxel:this.voxel?.stats,busy:this.busy,evictions:this.evictions,recommendedChunkSize:this.recommendedChunkSize,
      limits:{maxTextureDimension2D:this.device?.limits.maxTextureDimension2D,maxBufferSize:this.device?.limits.maxBufferSize,
        maxSampledTexturesPerShaderStage:this.device?.limits.maxSampledTexturesPerShaderStage,maxTextureArrayLayers:this.device?.limits.maxTextureArrayLayers},
      maskPlaneCount:this.maskPlaneCount,maskLayers:this.maskLayers,uploadBytes:this.uploadBytes??0};
  }
  materialTexture(label,images,options) {
    const loaded=super.materialTexture(label,images,options),{width,height}=images[0];
    const levels=options.mipmaps?Math.floor(Math.log2(Math.max(width,height)))+1:1;
    this.track(loaded.texture,label,mipBytes(width,height,images.length,levels,4),'materials');return loaded;
  }
  number(key,fallback) { const value=this.variant?.get(key);return value==null?fallback:Number(value); }
  // The shaders bound all neighbourhoods. Bake relief noise is a
  // function of the queried point, not walks through adjacent baked pixels.
  // Only height/mask/weather support extends the bake's field input apron.
  // The most the materials in use add to the relief. setMaterials replaces the map of them, so the bound is found once for each set.
  groundRelief() {
    if(this.groundReliefOf!==this.grounds){this.groundReliefBound=Math.max(0,...[...(this.grounds?.values()??[])].map(materialReliefBound));this.groundReliefOf=this.grounds;}
    return this.groundReliefBound;
  }
  reaches(heightBounds=this.config.heightBounds??[-90,300]) {
    const n=(k,f)=>this.number(k,f),rock=(k,f)=>this.rockMax(k,n(k,f));   // rock: a recipe number's largest over the rocks in use
    // H1: the close shadow march (6 px) and the cavity rings (4 px) plus the gradient's 1.4 sit inside the far taps' reach.
    // The shadow march (engine-frag.wgsl visibility, shadowNear) reads the surface out to 115.4 px (9^2 x 1.4 + 2, where its ninth sample once
    // stood), the authored height out to 203.6 px (12^2 x 1.4 + 2) and, as the sun goes down, on to 238.6 px and from there while a sample tests
    // a height under 240 above the pixel: those samples past 115.4 px need only the height grid (`far` widens the grid's apron, not the fields').
    // At every world's own sun there is no far march, and far is 203.6 px.
    const sun=this.sunVector(),rise=sun[2]/Math.hypot(sun[0],sun[1]),far=238.6*rise<240+1e-3?240/rise:12**2*1.4+2;
    const shadow=9**2*1.4+2,draw=Math.max(shadow,128,36,19,11,3,1.4,n('closeShadow',0)>0?6+1.4:0,60,n('cavity',0)>0?4+1.4:0);
    // P16: the largest class drawn has radius min(16, 3.3 x the median); a stone reaches 1.6 radii from its candidate (1.41 of a class radius at most) and a larger stone that suppresses it a little further, and the mask reads the heights 14 px out for a cliff's foot plus its gradient (5).
    const stones=n('boulders',0)>0?3.6*32+90:3.6*Math.min(16,3.3*rock('looseSize',6))+24;   // Boulders: a 32 px class, and the mask looks for the wall 80 px out
    const beach=Math.max(this.config.layers.includes('beach')?(this.config.material?.beachWidth??120)*n('beachWidth',.6):0,n('apron',0))*1.35*1.15;
    const bake=Math.max(19,stones,beach,rock('runoff',0)>0||rock('debrisAmount',0)>0||n('rimReach',0)>0||n('shoreRock',0)>0||n('shoreShelf',0)>0?180:0,this.plantLayers>0?PLANT_REACH+surfaceLookReach(this.surfaceLooks):0);   // plants placed by a rule that reads Sheltered or Distance to water read heights that far from each cell
    const direct=Math.max(61,Math.abs(n('waterSoft',32)));
    // A projection apron includes appearance displacement too. These are
    // bounds from the actual terms: cosine/value noise <=1, the crack search
    // visits at most +/-4 cells (point delta <4.9 cells per axis), and signed
    // style masks can multiply relief by four. This keeps a tall painted face
    // from disappearing merely because it started south of the output chunk.
    const relief=Math.abs(n('reliefAmount',.5)*n('reliefScale',28))*Math.max(2.5,.25*n('gentleRelief',.6))*Math.max(1,Math.abs(n('gentleRelief',.6)))*Math.max(1,1+.65*n('reliefPatchy',1))*4;
    const severity=Math.max(rock('crackSeverity',.6),.6),major=rock('crackSpacing',40),minor=major/3.2;
    const blocks=(.5*(1+3*severity)+1.225*major+.5*(.6+1.6*severity)+4.41*minor)*Math.max(rock('crackBlocks',.6),.6);
    const bands=columnRows(this.config.column).bands[0]*Math.max(Math.abs(rock('banding',0))*4,.8);
    // The bed's lumps (bedRelief) stay under the water plane, but the pictures are sensitive to this reach (Green's hills shade differently by about one unit of it), so it keeps counting them.
    const lumps=1.6*(Math.abs(n('plainRelief',1.2))+Math.abs(n('lumpRelief',4))+Math.abs(n('bedRelief',0)));
    const fine=Math.max(Math.abs(rock('fineRelief',0)),Math.abs(n('fineLevel',0)))*Math.abs(rock('fineSize',8))*.36;   // the bake's fine octaves (engine-common.wgsl fineOctaves): a quarter of each half wavelength (under fineSize / 4 summed), times the direction blend's sqrt 2
    const extra=relief+blocks+bands+lumps+fine+7.84*Math.abs(n('worms',0))+Math.abs(rock('looseSize',6))+Math.abs(n('rippleHeight',1.4))+(rock('debrisAmount',0)>0?1.5*rock('debrisDepth',4):0);
    const maxVisible=Math.max(this.config.seaLevel,heightBounds[1]+2.85+Math.abs(this.config.material?.surfaceRelief??1)*extra+4+this.groundRelief());
    // The surface facts read the authored height around a pixel in the color pass (engine-common.wgsl): distance to water out to
    // SURFACE_WATER_REACH (192 px), plus the height grid's linear filter. The color record's lattice keeps them (colorLattice).
    const look=192+2;
    return {draw,bake,direct,far,look,projection:[(this.config.seaLevel-this.config.baseHeight)/2,(maxVisible-this.config.baseHeight)/2]};
  }
  requiredRegion(request) {
    const size=request.worldSize??this.config.worldSize??this.size,grid=request.worldGrid??this.config.worldGrid??this.grid,spacing=(size-1)/(grid-1);
    if(!(size>1&&grid>1))throw new Error('nanolathe: invalid chunk world lattice');
    const {x,y,width,height}=request;
    if(![x,y,width,height].every(Number.isInteger)||width<1||height<1)throw new Error('nanolathe: chunk bounds must be integer pixels');
    const shift=request.exportArt?Math.floor(this.config.baseHeight/2):0;
    const reach=this.reaches(request.heightBounds);
    // The voxel lattice is global; projection and shading aprons determine
    // which native height/material inputs a screen rectangle needs.
    const fieldsX=clamp(Math.floor(x-reach.draw)-1,0,size-1),fieldsY=clamp(Math.floor(y+shift+reach.projection[0]-reach.draw)-1,0,size-1);
    const fieldsEndX=clamp(Math.ceil(x+width+reach.draw)+1,0,size-1),fieldsEndY=clamp(Math.ceil(y+shift+height+reach.projection[1]+reach.draw)+1,0,size-1);
    const input=inputReach(reach);
    // One extra grid sample covers linear filtering, including weatherAt's
    // deliberately corner-based (rather than texel-centred) UVs.
    const gx0=clamp(Math.floor((fieldsX-input)/spacing)-1,0,grid-1),gy0=clamp(Math.floor((fieldsY-input)/spacing)-1,0,grid-1);
    const gx1=clamp(Math.ceil((fieldsEndX+input)/spacing)+1,0,grid-1),gy1=clamp(Math.ceil((fieldsEndY+input)/spacing)+1,0,grid-1);
    return {x:gx0*spacing,y:gy0*spacing,width:(gx1-gx0)*spacing,height:(gy1-gy0)*spacing,
      gridOrigin:[gx0*spacing,gy0*spacing],gridWidth:gx1-gx0+1,gridHeight:gy1-gy0+1,gridSpacing:spacing,worldSize:size,worldGrid:grid,
      fieldsX,fieldsY,fieldsWidth:fieldsEndX-fieldsX+1,fieldsHeight:fieldsEndY-fieldsY+1,
      screenOrigin:[x,y+shift],reach};
  }
  // How far beyond a pixel its picture reads, whatever rectangle it is drawn in: requiredRegion's aprons, with room for the lattice's rounding.
  // An edit further away than this leaves the pixel as it is (sculpt-view-cells.js staleCells).
  inputApron(request) {
    const size=request.worldSize??this.config.worldSize??this.size,grid=request.worldGrid??this.config.worldGrid??this.grid,spacing=(size-1)/(grid-1);
    const shift=request.exportArt?Math.floor(this.config.baseHeight/2):0,reach=this.reaches(request.heightBounds),side=reach.draw+inputReach(reach)+3+2*spacing;
    return {left:side,right:side,top:side-shift-reach.projection[0],bottom:side+shift+reach.projection[1]};
  }
  // Whether one bake of a region fits the device's textures and storage bindings (e: estimate()'s answer for it).
  withinLimits(region,width,height,scale,e) {
    region=alignedFieldRegion(region,scale);const raster=scale<1?scale:Math.max(1,scale/2);
    return Math.max(fieldDimension(region.fieldsWidth,scale),fieldDimension(region.fieldsHeight,scale),region.gridWidth,region.gridHeight,Math.ceil(width/raster)+2,Math.ceil(height/raster)+2)<=this.limit&&
      e.geometryRecord<=this.device.limits.maxStorageBufferBindingSize;
  }
  // Relief and cached output use scale s. Color is evaluated at up to four
  // native samples per output pixel, then filtered after shading and palette mapping.
  estimate(region,width,height,maskPlaneCount=this.maskPlaneCount,scale=1,{budgetBytes=this.budgetBytes,reservedBytes=this.reservedBytes,pixelScale=scale,fastRaster=false}={}) {
    region=alignedFieldRegion(region,scale);
    // Every level uses its exact input lattice and one field-filter guard.
    // Texture padding is not terrain data and need not occupy the color cache.
    // Per texel: height 4 + routes 4 + weather/material 4 layers x 4, then 4 a mask layer.
    const fieldScale=fieldLevel(scale),field=fieldDimension(region.fieldsWidth,scale)*fieldDimension(region.fieldsHeight,scale)*8;
    const maskLayers=Math.max(1,Math.ceil(maskPlaneCount/4)),input=(region.gridWidth*region.gridHeight)*(24+maskLayers*4);
    const gw=region.gridWidth,gh=region.gridHeight,packing=this.maskPacking(gw,gh,budgetBytes),maskPack=packing.bytes+packing.settingsBytes;
    const rasterScale=fastRaster?pixelScale:scale<1?scale:Math.max(1,scale/2);
    // Presentation, persistent color, and the copied output image.
    const output=Math.ceil(width/rasterScale)*Math.ceil(height/rasterScale)*8+Math.ceil(width/pixelScale)*Math.ceil(height/pixelScale)*4;
    // The loose-stone / plant mask survives chunk reuse. Include its current
    // allocation and the largest next allocation before reserving voxel memory.
    const margin=Math.max(Math.ceil(3.6*(this.number('boulders',0)>0?32:Math.min(16,3.3*this.rockMax('looseSize',this.number('looseSize',6)))))+4,PLANT_REACH);
    const loose=Math.max(this.looseBuffer?.size??16,(Math.ceil((region.fieldsWidth+2*fieldScale+2*margin)/4)+2)*(Math.ceil((region.fieldsHeight+2*fieldScale+2*margin)/4)+2)*32);
    const rockWeather=this.rockMax('runoff',this.number('runoff',0))>0||this.rockMax('debrisAmount',this.number('debrisAmount',0))>0||this.number('rimReach',0)>0||this.number('shoreRock',0)>0||this.number('shoreShelf',0)>0?rockWeatherBytes(region.fieldsWidth+2*fieldScale,region.fieldsHeight+2*fieldScale):0;
    // D is released before mask packing, so their scratch reservations overlap.
    const voxel=Math.min(64*MB,budgetBytes*.35),geometryPixels=(Math.ceil(width/rasterScale)+2)*(Math.ceil(height/rasterScale)+2),geometryRecord=geometryPixels*SURFACE_RECORD_BYTES,geometry=geometryPixels*(SURFACE_RECORD_BYTES+4);
    return {field,input,output,loose,rockWeather,maskPlaneCount,maskLayers,voxel,geometry,geometryRecord,maskPack,colorCacheBytes:this.colorBytes,workingBytes:field+input+output+loose+Math.max(voxel,maskPack)+rockWeather+geometry,
      retainedBytes:this.fixedBytes,reservedBytes,gpuBytes:this.fixedBytes+reservedBytes+this.colorBytes+field+input+output+loose+Math.max(voxel,maskPack)+rockWeather+geometry,
      cpuRetainedBytes:this.cpuRetainedBytes,cpuUploadBytes:input,cpuPeakBytes:this.cpuRetainedBytes+input};
  }

  // Budget probes are pure: a view-size trial must not evict an active bake.
  chunkSize(maximum=this.config.chunkSize??512,budgetBytes=this.budgetBytes,reservedBytes=this.reservedBytes) {
    let size=Math.floor(maximum/32)*32;
    while(size>=32) {
      const region=this.requiredRegion({x:Math.floor(this.size/2),y:Math.floor(this.size/2),width:size,height:size}),e=this.estimate(region,size,size,this.maskPlaneCount,1,{budgetBytes,reservedBytes});
      if(Math.max(fieldDimension(region.fieldsWidth),fieldDimension(region.fieldsHeight),region.gridWidth,region.gridHeight,size+2)<=this.limit&&
        e.gpuBytes-e.colorCacheBytes<=budgetBytes&&e.geometryRecord<=this.device.limits.maxStorageBufferBindingSize)return size;
      size=Math.floor(size/64)*32;
    }
    throw new Error('nanolathe: terrain materials and a 32 px chunk exceed the GPU memory budget');
  }
  // Reserve the parent's copied output images against the same terrain budget.
  // Estimates count application texture formats and buffers, not driver overhead.
  setBudget(bytes,reservedBytes=this.reservedBytes) { return this.setBudgetMB(bytes/MB,reservedBytes); }
  setBudgetMB(value,reservedBytes=this.reservedBytes) {
    if(!Number.isFinite(value)||value<=0||!Number.isFinite(reservedBytes)||reservedBytes<0)throw new Error('nanolathe: invalid GPU memory budget');
    this.budgetBytes=value*MB;this.reservedBytes=reservedBytes;
    if(!this.busy&&this.completedChunk===this.previousChunk)this.voxel?.clear();
    this.trimColorTiles(()=>this.residentBytes+this.reservedBytes<=this.budgetBytes);
    this.captureWorking();this.trimWorking(new Set([this.activeInput,this.activeLevel]),()=>this.residentBytes+this.reservedBytes<=this.budgetBytes);
    if(this.residentBytes+this.reservedBytes>this.budgetBytes)this.evict();
    this.recommendedChunkSize=this.chunkSize();this.recordMemory();return this.recommendedChunkSize;
  }
  texture(label,width,height,layers,format,bytes,usage,kind='working') {
    return this.track(this.device.createTexture({label,size:[width,height,layers],format,usage}),label,width*height*layers*bytes,kind);
  }
  // Texture capacity is cached, never its rendered contents. Every job still
  // feeds and bakes the same window. Coarse/quarter levels share an input set
  // whenever their exact padded lattice dimensions match.
  captureWorking(){
    if(this.activeLevel)Object.assign(this.activeLevel,{fieldsTexture:this.fieldsTexture,voxelColor:this.voxelColor,rock:Object.fromEntries(ROCK_WORKING.map(k=>[k,this.rockWeather[k]]))});
  }
  workingGroups(){return [...this.inputSets].map(([key,state])=>({kind:'input',key,state})).concat([...this.levelSets].map(([key,state])=>({kind:'level',key,state})));}
  workingResources(state){return state.textures??[state.fieldsTexture,state.voxelColor,...(state.rock?.owned??[])].filter(Boolean);}
  workingBytes(state){return this.workingResources(state).reduce((n,r)=>n+(this.resources.get(r)?.bytes??0),0);}
  emptyRock(){return {owned:[],final:null,source:null,rim:null,key:''};}
  dropWorking({kind,key,state}){
    for(const r of new Set(this.workingResources(state)))this.release(r);
    if(kind==='input'){
      this.inputSets.delete(key);if(this.activeInput===state){this.activeInput=null;for(const k of INPUT_TEXTURES)this[k]=null;}
    }else{
      this.levelSets.delete(key);if(this.activeLevel===state){this.activeLevel=null;this.fieldsTexture=this.voxelColor=null;Object.assign(this.rockWeather,this.emptyRock());}
    }
    this.bindGroups={};
  }
  capInputSets(keep,limit=INPUT_SETS){
    const idle=[...this.inputSets].filter(([,state])=>state!==keep).sort((a,b)=>b[1].used-a[1].used);
    for(const [key,state] of idle.slice(Math.max(0,limit-1)))this.dropWorking({kind:'input',key,state});
  }
  trimWorking(keep,enough){
    for(const group of this.workingGroups().filter(g=>!keep.has(g.state)).sort((a,b)=>a.state.used-b.state.used)){
      if(enough())break;this.dropWorking(group);
    }
  }
  makeWorkingRoom(bytes){
    this.captureWorking();
    const enough=()=>this.residentBytes+this.reservedBytes+bytes<=this.budgetBytes;
    if(!enough())this.voxel?.dropPool();
    this.trimColorTiles(enough);this.trimWorking(new Set([this.activeInput,this.activeLevel]),enough);return enough();
  }
  async allocate(region,gridWidth,gridHeight,world_width,world_height,fed=false,scale=1,pixelScale=scale) {
    region=alignedFieldRegion(region,scale);this.geometryValid=false;this.inputsPacked=false;   // fresh textures; the upload or feed that follows writes them raw
    this.voxel.clear();
    const rasterScale=this.fastRaster?pixelScale:scale<1?scale:Math.max(1,scale/2),width=Math.ceil(world_width/rasterScale),height=Math.ceil(world_height/rasterScale);   // Preview raster and output share pixels; finals retain supersampling.
    const fieldScale=fieldLevel(scale),fw=fieldDimension(region.fieldsWidth,scale),fh=fieldDimension(region.fieldsHeight,scale),gw=gridWidth,gh=gridHeight;

    this.trimColorTiles(()=>this.estimate({...region,gridWidth,gridHeight},world_width,world_height,this.maskPlaneCount,scale,{pixelScale,fastRaster:this.fastRaster}).gpuBytes<=this.budgetBytes);
    let e=this.estimate({...region,gridWidth,gridHeight},world_width,world_height,this.maskPlaneCount,scale,{pixelScale,fastRaster:this.fastRaster});
    const required=e.gpuBytes;
    if(Math.max(fw,fh,gw,gh,width+2,height+2)>this.limit||required>this.budgetBytes||e.geometryRecord>this.device.limits.maxStorageBufferBindingSize){
      // H13: the parts of the estimate, so a refusal says which one crossed the budget (reserved is the canvas, the paged fields and the image cache).
      const mb=n=>Math.ceil(n/MB),parts=`fixed ${mb(e.retainedBytes)}, reserved ${mb(e.reservedBytes)}, field ${mb(e.field)}, input ${mb(e.input)}, loose ${mb(e.loose)}, rock weather ${mb(e.rockWeather)}, voxels ${mb(e.voxel)}, geometry ${mb(e.geometry)}, mask staging ${mb(e.maskPack)}, output ${mb(e.output)} of ${mb(this.budgetBytes)}`;
      throw new Error(`nanolathe: chunk needs ${mb(required)} MB of GPU memory (${parts}); use chunks of ${this.chunkSize()} px or smaller`);
    }
    this.captureWorking();this.voxel.clear();
    const inputKey=[gw,gh,this.maskLayers,fed].join(','),levelKey=[fw,fh].join(',');
    let input=this.inputSets.get(inputKey),level=this.levelSets.get(scale);
    if(level&&level.key!==levelKey){this.dropWorking({kind:'level',key:scale,state:level});level=null;}
    if(!input){input={used:0,textures:[]};this.inputSets.set(inputKey,input);}
    this.capInputSets(input);
    if(!level){level={key:levelKey,used:0,rock:this.emptyRock(),fieldsTexture:null,voxelColor:null};this.levelSets.set(scale,level);}
    if(level.voxelColor&&(level.voxelColor.width!==width||level.voxelColor.height!==height)){this.release(level.voxelColor);level.voxelColor=null;}
    const rockBytes=level.rock.owned.reduce((n,r)=>n+(this.resources.get(r)?.bytes??0),0);
    if(rockBytes>e.rockWeather){for(const r of level.rock.owned)this.release(r);level.rock=this.emptyRock();}
    const keep=new Set([input,level]),unused=()=>this.workingGroups().filter(g=>!keep.has(g.state)).reduce((n,g)=>n+this.workingBytes(g.state),0);
    this.trimWorking(keep,()=>required+unused()<=this.budgetBytes);
    if(this.maskLayers>this.device.limits.maxTextureArrayLayers)throw new Error('nanolathe: mask planes exceed the device texture array limit');
    const T=GPUTextureUsage,read=T.TEXTURE_BINDING|T.COPY_DST|(fed?T.STORAGE_BINDING:0);
    // Reused textures allocate nothing; an empty error scope only adds an IPC
    // round trip to every tile. Keep every actual allocation (and the forced
    // failure probe) inside the scope.
    if(this.failWorkingAllocation||!input.textures.length||!level.fieldsTexture)try{
      await terrainAllocation(this.device,()=>{
      if(this.failWorkingAllocation){this.failWorkingAllocation=false;throw new TerrainMemoryError('Forced working-set allocation failure.');}
      if(!input.textures.length){
        const make=(key,label,layers,format,bytes)=>{input[key]=this.texture(label,gw,gh,layers,format,bytes,read|(key==='heightTexture'?T.COPY_SRC:0));input.textures.push(input[key]);};
        make('heightTexture','chunk height',1,'r32float',4);make('routeTexture','chunk routes',1,'rgba8unorm',4);
        input.gridTexture=this.texture('chunk weather and material',gw,gh,4,'rgba8unorm',4,read|T.COPY_SRC);input.textures.push(input.gridTexture);input.maskTexture=this.texture('chunk masks',gw,gh,this.maskLayers,'rgba8snorm',4,read|T.COPY_SRC);input.textures.push(input.maskTexture);
      }
      if(!level.fieldsTexture)level.fieldsTexture=this.texture('chunk fields',fw,fh,1,'rgba16float',8,T.STORAGE_BINDING|T.TEXTURE_BINDING);
      });
    }catch(error){this.dropWorking({kind:'input',key:inputKey,state:input});this.dropWorking({kind:'level',key:scale,state:level});throw error;}
    this.activeInput=input;this.activeLevel=level;this.colorRegion=region;input.used=level.used=++this.workingTick;
    for(const k of INPUT_TEXTURES)this[k]=input[k];this.colorMaskTexture=this.maskTexture;
    this.fieldsTexture=level.fieldsTexture;this.voxelColor=level.voxelColor;Object.assign(this.rockWeather,level.rock);
    // The loose buffer can grow on another level, so its output bind group is fresh.
    this.fieldsOut=this.makeFieldsOut();this.bindGroups={};
    if(this.canvas.width!==width)this.canvas.width=width;if(this.canvas.height!==height)this.canvas.height=height;
    this.outputCanvas??=new OffscreenCanvas(width,height);
    const ow=Math.ceil(world_width/pixelScale),oh=Math.ceil(world_height/pixelScale);
    if(this.outputCanvas.width!==ow)this.outputCanvas.width=ow;if(this.outputCanvas.height!==oh)this.outputCanvas.height=oh;
    this.outputBytes=width*height*4+ow*oh*4;
    // The allocation covers this region and one filtering guard texel.
    this.bakeWidth=fw;this.bakeHeight=fh;
    this.bakeWindow=[region.fieldsX,region.fieldsY,this.bakeWidth*fieldScale,this.bakeHeight*fieldScale];this.f('uChunkFieldsOrigin',[region.fieldsX,region.fieldsY]);this.f('uChunkFieldsSize',[fw,fh]);
    this.f('uChunkGridSize',[gw,gh]);this.f('uChunkGridCount',[gridWidth,gridHeight]);
    this.f('uChunkScreenOrigin',region.screenOrigin);this.f('uChunkScale',rasterScale);this.f('uChunkFieldScale',fieldScale);   // Shared shader coordinates stay in world pixels at every display scale.
    // Keep native material variance before nonlinear coverage and palette mapping.
    // Averaging these inputs first changes the mean rendered color at lower resolutions.
    this.fieldsDirty=true;
    this.recordMemory();return {gw,gh,fw,fh};
  }
  maskPlanes(request) {
    const supplied=request.maskPlanes??request.masks;
    return Array.isArray(supplied)?supplied:(this.config.maskKeys??MASK_KEYS).map(k=>supplied?.[k]??request.fields?.[k]);
  }
  upload(request,region,{gw,gh},planes) {
    this.inputsPacked=false;   // the raw planes this writes are what the bake reads
    const fields=request.fields,n=request.gridWidth*(request.gridHeight??request.gridWidth),w=request.gridWidth,h=request.gridHeight??request.gridWidth;
    if(!fields?.h||fields.h.length!==n)throw new Error('nanolathe: invalid regional height field');
    const spacing=request.gridSpacing??region.gridSpacing,origin=request.gridOrigin??region.gridOrigin;
    if(Math.abs(spacing-region.gridSpacing)>1e-7)throw new Error('nanolathe: regional fields must keep the global grid spacing');
    const ox=Math.round(origin[0]/spacing),oy=Math.round(origin[1]/spacing);
    if(Math.abs(ox*spacing-origin[0])>1e-5||Math.abs(oy*spacing-origin[1])>1e-5)throw new Error('nanolathe: regional field origin is off the global lattice');
    const need=region.gridOrigin.map(v=>Math.round(v/spacing));
    if(ox>need[0]||oy>need[1]||ox+w<need[0]+region.gridWidth||oy+h<need[1]+region.gridHeight)
      throw new Error('nanolathe: regional fields do not cover the shader apron; call requiredRegion first');
    this.f('uChunkGridOrigin',[ox,oy]);
    for(const plane of planes)if(plane&&plane.length!==n)throw new Error('nanolathe: invalid regional mask plane dimensions');
    const pixels=gw*gh,height=new Float32Array(pixels),routes=new Uint8Array(pixels*4),grid=new Uint8Array(pixels*16),masks=new Int8Array(pixels*this.maskLayers*4);
    const painted=new Array(planes.length).fill(0),toByte=v=>Math.round(clamp(v??0,0,1)*255);
    this.uploadBytes=height.byteLength+routes.byteLength+grid.byteLength+masks.byteLength;
    this.cpuWorkingBytes=this.uploadBytes;this.cpuUploadBytes=Math.max(this.cpuUploadBytes,this.uploadBytes);this.recordMemory();
    const weather=request.weather??fields.weather,material=request.material??fields.material;
    // H7 2c: the same bytes as the per-pixel form this replaces (which built three arrays per pixel and followed optional chains),
    // with every plane looked up once. A plane the request does not carry stays at the zero the buffers start with, which is
    // what toByte(undefined) and a missing mask value give.
    const names=['flow','deposit','talus','sand'],wearNames=['wear','wet','hard','slope'],fallNames=['fx','fy','channel','ridge'];
    const plane=(names2,k)=>Array.isArray(weather)?weather[k]:weather?.[names2[k]];
    const wp=[0,1,2,3].map(k=>plane(names,k)),wearP=[0,1,2,3].map(k=>weather?.[wearNames[k]]),fallP=[0,1,2,3].map(k=>weather?.[fallNames[k]]);
    const fr=fields.r,fc=fields.c,fv=fields.v,fx=fields.x,fh=fields.h,fu=fields.u,exportArt=request.exportArt,sea=this.config.seaLevel;
    const gridPlanes=[]; // [plane, byte offset of the layer, channel]
    for(let k=0;k<4;k++){if(wp[k])gridPlanes.push([wp[k],0,k]);if(wearP[k])gridPlanes.push([wearP[k],pixels*8,k]);if(fallP[k])gridPlanes.push([fallP[k],pixels*12,k]);}
    const lastRow=h-1,lastCol=w-1;
    for(let y=0;y<gh;y++) {
      const row=Math.min(y,lastRow)*w;
      for(let x=0;x<gw;x++) {
        const src=row+Math.min(x,lastCol),dst=y*gw+x,d4=dst*4;
        const art=fu?fh[src]-fu[src]:fh[src];   // the art's height: less the undulation it does not show (engine-feed.wgsl feedMain)
        height[dst]=(exportArt?clamp(art,0,255):art)-sea;
        routes[d4]=toByte(fr?.[src]);routes[d4+1]=toByte(fc?.[src]);routes[d4+2]=Math.round((clamp(fv?.[src]??0,-1,1)*.5+.5)*255);routes[d4+3]=toByte(fx?.[src]);
        for(let k=0;k<planes.length;k++){const pk=planes[k];if(!pk)continue;const v=pk[src]??0;masks[(k>>2)*pixels*4+d4+(k&3)]=v;if(v!==0)painted[k]=1;}
        if(material)for(let k=0;k<4;k++)grid[pixels*4+d4+k]=toByte(material[src*4+k]);
        for(let j=0;j<gridPlanes.length;j++){const g=gridPlanes[j];grid[g[1]+d4+g[2]]=toByte(g[0][src]);}
      }
    }
    const q=this.device.queue;q.writeTexture({texture:this.heightTexture},height,{bytesPerRow:gw*4},[gw,gh]);q.writeTexture({texture:this.routeTexture},routes,{bytesPerRow:gw*4},[gw,gh]);
    q.writeTexture({texture:this.gridTexture},grid,{bytesPerRow:gw*4,rowsPerImage:gh},[gw,gh,4]);q.writeTexture({texture:this.maskTexture},masks,{bytesPerRow:gw*4,rowsPerImage:gh},[gw,gh,this.maskLayers]);
    const flags={paintOn:painted.slice(0,9).some(Boolean),scatterOn:painted[4],styleOn:painted.slice(5,9).some(Boolean),waterOn:painted.slice(9,11).some(Boolean)||painted[18],lumpOn:painted[12],overrideOn:painted.slice(14,18).some(Boolean),rockIdOn:painted[20],groundIdOn:painted[21],...request.maskFlags};
    for(const k of ChunkTerrainRenderer.FLAGS)this.i('u'+k[0].toUpperCase()+k.slice(1),flags[k]??0);
    this.materialReady=Boolean(material);this.weatherMaps=Boolean(weather?.wear);this.cpuWorkingBytes=0;
  }
  // H7b: the seven painted-mask flags (uniforms that gate whole branches) used to come back to the CPU through a mapped read, a full GPU round trip
  // (about 8 ms) between the feed pass and the draw. They are now expanded from the feed pass's word by one more tiny pass and copied into the
  // uniform buffer inside the same submission, so nothing waits. The expansion is the arithmetic the CPU applied to the word:
  //   paintOn: any of bits 0-8, scatterOn: bit 4, styleOn: any of 5-8, waterOn: any of 9-10 or 18, lumpOn: bit 12, overrideOn: any of 14-17,
  //   rockIdOn: bit 20 (a cell claimed for a rock other than the world's own).
  // While it is in use, flushUniforms writes the CPU copy around those seven fields, so the CPU never overwrites the GPU's values.
  static FLAGS=['paintOn','scatterOn','styleOn','waterOn','lumpOn','overrideOn','rockIdOn','groundIdOn'];
  flagPass() {
    if(this.flagsPass)return this.flagsPass;
    const device=this.device,module=device.createShaderModule({label:'chunk flags',code:`
      @group(0) @binding(0) var<storage, read> painted: array<u32>;
      @group(0) @binding(1) var<storage, read_write> flags: array<u32, 8>;
      fn any_(w: u32, a: u32, b: u32) -> u32 { let mask = ((1u << (b - a)) - 1u) << a; return select(0u, 1u, (w & mask) != 0u); }
      @compute @workgroup_size(1) fn main() {
        let w = painted[0];
        flags[0] = any_(w, 0u, 9u);
        flags[1] = (w >> 4u) & 1u;
        flags[2] = any_(w, 5u, 9u);
        flags[3] = max(any_(w, 9u, 11u), (w >> 18u) & 1u);
        flags[4] = (w >> 12u) & 1u;
        flags[5] = any_(w, 14u, 18u);
        flags[6] = (w >> 20u) & 1u;
        flags[7] = (w >> 21u) & 1u;
      }`});
    const pipe=device.createComputePipeline({label:'chunk flags',layout:'auto',compute:{module,entryPoint:'main'}});
    const out=device.createBuffer({label:'chunk flags out',size:32,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
    const offsets=ChunkTerrainRenderer.FLAGS.map(k=>this.layout.fields.get(k).offset);
    return this.flagsPass={pipe,out,offsets,ranges:[...offsets].sort((a,b)=>a-b)};
  }
  gpuWrittenUniforms(){return new Set(this.gpuFlags?ChunkTerrainRenderer.FLAGS:[]);}   // the flag pass writes these on the GPU (flagPass)
  flushUniforms() {
    if(!this.gpuFlags)return super.flushUniforms();
    if(!this.uniformsDirty)return;
    const data=this.uniformData;let at=0;
    for(const o of this.flagsPass.ranges){if(o>at)this.device.queue.writeBuffer(this.uniformBuffer,at,data,at,o-at);at=o+4;}
    if(at<data.byteLength)this.device.queue.writeBuffer(this.uniformBuffer,at,data,at,data.byteLength-at);
    this.uniformsDirty=false;
  }
  // H6b: engine-feed.wgsl's feedMain makes the chunk's height, route, weather and mask textures from the whole-map buffers: the same
  // arithmetic as the CPU read (the weather blend) and `upload` (the export clamp, the byte conversions, the edge repeat), in f32. The
  // painted flags come back as a 25-bit word (one small mapped read), then set the same uniforms `upload` does.
  async feedFromGpu(request,region,{gw,gh},feed,passes) {
    this.inputsPacked=false;   // the feed writes the raw lattice the bake reads
    const device=this.device,spacing=region.gridSpacing,ox=Math.round(region.gridOrigin[0]/spacing),oy=Math.round(region.gridOrigin[1]/spacing);
    this.f('uChunkGridOrigin',[ox,oy]);
    const encoder=device.createCommandEncoder({label:'chunk feed'});
    // H5b: a paged map gathers the chunk's lattice from the pages into a staging set laid out as a small whole map (origin 0, stride = the lattice's width).
    const src=feed.gather?feed.gather(encoder,passes):feed,gathered=Boolean(feed.gather);
    const uniform=feedUniform(device,{grid:gathered?src.grid:feed.grid,cells:gathered?src.cells:feed.grid*feed.grid,ox:gathered?0:ox-(src.origin?.[0]??0),oy:gathered?0:oy-(src.origin?.[1]??0),gw,gh,cw:region.gridWidth,ch:region.gridHeight,sea:this.config.seaLevel,
      mode:(src.weather?1:0)|(src.maps?2:0)|(request.exportArt?4:0)|(src.field?8:0),invalidRect:src.invalidRect});
    this.feedDummy??=device.createBuffer({label:'feed absent',size:16,usage:GPUBufferUsage.STORAGE});
    const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST,painted=device.createBuffer({label:'feed painted',size:16,usage:S}),stage=device.createBuffer({label:'feed painted read',size:16,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
    const none={buffer:this.feedDummy},res={'0.0':{buffer:uniform},'0.1':{buffer:src.planes},'0.2':{buffer:src.masks},'2.0':src.weather?{buffer:src.weather}:none,
      '2.1':src.maps?{buffer:src.maps[0]}:none,'2.2':src.maps?{buffer:src.maps[1]}:none,'2.3':src.maps?{buffer:src.maps[2]}:none,'2.4':{buffer:painted},
      '2.5':this.heightTexture.createView(),'2.6':this.routeTexture.createView(),'2.7':this.gridTexture.createView({dimension:'2d-array'}),'2.8':this.maskTexture.createView({dimension:'2d-array'}),'2.9':src.field?{buffer:src.field}:none};
    const pass=encoder.beginComputePass({label:'chunk feed'});
    pass.setPipeline(passes.pipes.feedMain);for(const [g,bg] of passes.groups('feedMain',res))pass.setBindGroup(g,bg);
    pass.dispatchWorkgroups(Math.ceil(gw/8),Math.ceil(gh/8));pass.end();
    const onGpu=!request.maskFlags;   // an explicit flag override (none on the map canvas) keeps the read-back below
    if(onGpu){
      const f=this.flagPass(),flagPass=encoder.beginComputePass({label:'chunk flags'});
      flagPass.setPipeline(f.pipe);flagPass.setBindGroup(0,device.createBindGroup({layout:f.pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:painted}},{binding:1,resource:{buffer:f.out}}]}));
      flagPass.dispatchWorkgroups(1);flagPass.end();
      f.offsets.forEach((o,i)=>encoder.copyBufferToBuffer(f.out,i*4,this.uniformBuffer,o,4));this.gpuFlags=true;
    }else encoder.copyBufferToBuffer(painted,0,stage,0,16);
    device.queue.submit([encoder.finish()]);src.tmp?.forEach(b=>b.destroy());feed.release?.();   // submitted: the buffers it reads may be destroyed now
    this.uploadBytes=0;this.cpuUploadBytes=0;
    if(onGpu){painted.destroy();stage.destroy();uniform.destroy();}
    else{
      await stage.mapAsync(GPUMapMode.READ);const word=new Uint32Array(stage.getMappedRange().slice(0))[0];stage.unmap();stage.destroy();painted.destroy();uniform.destroy();
      const on=k=>(word>>>k)&1,any=(a,b)=>{for(let k=a;k<b;k++)if(on(k))return 1;return 0;};
      const flags={paintOn:any(0,9),scatterOn:on(4),styleOn:any(5,9),waterOn:any(9,11)||on(18),lumpOn:on(12),overrideOn:any(14,18),rockIdOn:on(20),groundIdOn:on(21),...request.maskFlags};
      for(const k of ChunkTerrainRenderer.FLAGS)this.i('u'+k[0].toUpperCase()+k.slice(1),flags[k]??0);
    }
    this.materialReady=Boolean(src.field);this.weatherMaps=Boolean(src.maps);   // the material field rides in layer 1 when the Time pass made one
  }
  maskPacking(width,height,budgetBytes=this.budgetBytes){
    const row=Math.ceil(width/64)*64,limit=Math.min(64*MB,budgetBytes*.35,this.device.limits.maxStorageBufferBindingSize),rows=Math.min(height,Math.max(1,Math.floor(limit/(row*24)))),bands=Math.ceil(height/rows);
    return {row,rows,bands,bytes:row*rows*24,settingsBytes:bands*this.device.limits.minUniformBufferOffsetAlignment};
  }
  async packColorMasks(encoder){
    const texture=this.maskTexture,d=this.device,width=texture.width,height=texture.height,stride=d.limits.minUniformBufferOffsetAlignment,{row,rows:bandRows,bands,bytes,settingsBytes}=this.maskPacking(width,height);
    if(!this.maskPackBuffer||!this.resources.has(this.maskPackBuffer)||this.maskPackBuffer.size!==bytes||!this.resources.has(this.maskPackSettings)||this.maskPackSettings.size!==settingsBytes){
      this.release(this.maskPackBuffer);this.release(this.maskPackSettings);
      await terrainAllocation(d,()=>{
        this.maskPackBuffer=d.createBuffer({label:'color input staging',size:bytes,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});this.track(this.maskPackBuffer,'color input staging',bytes,'working');
        this.maskPackSettings=d.createBuffer({label:'color mask bands',size:settingsBytes,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});this.track(this.maskPackSettings,'color mask bands',settingsBytes,'working');
      });
    }
    const settings=new Uint32Array(settingsBytes/4);for(let band=0;band<bands;band++){settings[band*stride/4]=band*bandRows;settings[band*stride/4+1]=Math.min(bandRows,height-band*bandRows);}d.queue.writeBuffer(this.maskPackSettings,0,settings);
    const group=d.createBindGroup({layout:this.colorMaskLayout,entries:[{binding:0,resource:texture.createView({dimension:'2d-array'})},{binding:1,resource:{buffer:this.maskPackBuffer}},{binding:2,resource:{buffer:this.maskPackSettings,size:16}},{binding:3,resource:this.gridTexture.createView({dimension:'2d-array'})}]});
    for(let band=0;band<bands;band++){
      const y=band*bandRows,rows=Math.min(bandRows,height-y),pass=encoder.beginComputePass({label:'color mask pack'});pass.setPipeline(this.colorMaskPipeline);pass.setBindGroup(0,group,[band*stride]);pass.dispatchWorkgroups(Math.ceil(width/8),Math.ceil(rows/8));pass.end();
      encoder.copyBufferToTexture({buffer:this.maskPackBuffer,bytesPerRow:row*4,rowsPerImage:rows},{texture:this.colorMaskTexture,origin:[0,y,0]},[width,rows,3]);
      encoder.copyBufferToTexture({buffer:this.maskPackBuffer,offset:row*rows*12,bytesPerRow:row*4,rowsPerImage:rows},{texture:this.gridTexture,origin:[0,y,0]},[width,rows,3]);
    }
    // The packed form replaced the raw inputs in place; a bake or draw outside this
    // chunk's own upload-to-draw sequence (the console timers) must not read them as raw.
    this.inputsPacked=true;
  }

  // Geometry and surface textures transfer from the mutable workspace; only
  // cropped height, packed masks and weather/material are copied. Evict these before reusable work.
  colorResources(){return [...new Set([this.geometryRecord,this.fieldsTexture,this.rockWeather.final,this.rockWeather.source,this.rockWeather.rim].filter(r=>this.resources.get(r)?.kind==='working'))];}
  // Color still needs the field window and its direct sampling reach, but none of the extra
  // lattice apron used to bake it or march distant shadows (those are in the geometry record).
  colorLattice(){
    const r=this.colorRegion,spacing=r.gridSpacing,ox=Math.round(r.gridOrigin[0]/spacing),oy=Math.round(r.gridOrigin[1]/spacing),apron=Math.max(5,r.reach.direct-r.reach.draw,r.reach.look-r.reach.draw);
    const first=(p,o,n)=>clamp(Math.floor((p-apron)/spacing)-1-o,0,n-1),last=(p,o,n)=>clamp(Math.ceil((p+apron)/spacing)+1-o,0,n-1);
    const x=first(r.fieldsX,ox,r.gridWidth),y=first(r.fieldsY,oy,r.gridHeight),width=last(r.fieldsX+r.fieldsWidth-1,ox,r.gridWidth)-x+1,height=last(r.fieldsY+r.fieldsHeight-1,oy,r.gridHeight)-y+1;
    return {x,y,width,height,origin:[ox+x,oy+y],bytes:width*height*28+this.layout.size+16};
  }
  colorTileBytes(){return this.colorResources().reduce((n,r)=>n+this.resources.get(r).bytes,0)+this.colorLattice().bytes;}
  async retainColorTile(){
    if(this.busy||!this.geometryValid||!this.activeInput||!this.activeLevel)return null;
    const lattice=this.colorLattice();if(!this.makeWorkingRoom(lattice.bytes))return null;
    this._busy=true;try {
      const owned=this.colorResources(),source={heightTexture:null,gridTexture:null,maskTexture:this.emptyColorMasks,colorMasks:null,fieldsTexture:this.fieldsTexture,rockWeather:{empty:this.rockWeather.empty,final:this.rockWeather.final,source:this.rockWeather.source,rim:this.rockWeather.rim}};
      const tile={owned,source,world:this.geometryUniformSnapshot.slice(),cpu:this.uniformData.slice(0),width:this.canvas.width,height:this.canvas.height,outWidth:this.outputCanvas.width,outHeight:this.outputCanvas.height,record:this.geometryRecord,gpuFlags:this.gpuFlags,users:0,retired:false};
      try{await terrainAllocation(this.device,()=>{
        source.heightTexture=this.texture('retained color height',lattice.width,lattice.height,1,'r32float',4,GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST,'color-cache');
        source.gridTexture=this.texture('retained color weather and material',lattice.width,lattice.height,3,'rgba8unorm',4,GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST,'color-cache');
        source.colorMasks=this.texture('retained color masks',lattice.width,lattice.height,3,'rgba8snorm',4,GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST,'color-cache');
        tile.uniform=this.device.createBuffer({label:'retained color uniforms',size:this.layout.size,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});this.track(tile.uniform,'retained color uniforms',this.layout.size,'color-cache');
        tile.frame=this.device.createBuffer({label:'retained color frame',size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});this.track(tile.frame,'retained color frame',16,'color-cache');
      });}catch(error){this.release(tile.uniform);this.release(tile.frame);this.release(source.colorMasks);this.release(source.gridTexture);this.release(source.heightTexture);throw error;}
      this.device.queue.writeBuffer(tile.frame,0,new Uint32Array([tile.width+2,tile.height+2,0,0]));
      const encoder=this.device.createCommandEncoder({label:'retain color flags'});encoder.copyBufferToBuffer(this.uniformBuffer,0,tile.uniform,0,this.layout.size);
      for(const [from,to,layers]of [[this.heightTexture,source.heightTexture,1],[this.maskTexture,source.colorMasks,3],[this.gridTexture,source.gridTexture,3]])encoder.copyTextureToTexture({texture:from,origin:[lattice.x,lattice.y,0]},{texture:to},[lattice.width,lattice.height,layers]);
      this.device.queue.submit([encoder.finish()]);
      // Keep the global sample phase. Only the regional origin/count change; fields and the
      // geometry keep their original coordinates. Copy GPU-written availability flags first.
      for(const [name,value]of [['chunkGridOrigin',lattice.origin],['chunkGridSize',[lattice.width,lattice.height]],['chunkGridCount',[lattice.width,lattice.height]]]){
        const offset=this.layout.fields.get(name).offset;new Float32Array(tile.cpu,offset,2).set(value);this.device.queue.writeBuffer(tile.uniform,offset,tile.cpu,offset,8);
      }
      tile.owned.push(tile.uniform,tile.frame,source.colorMasks,source.gridTexture,source.heightTexture);tile.bytes=tile.owned.reduce((n,r)=>n+this.resources.get(r).bytes,0);for(const r of tile.owned)this.resources.get(r).kind='color-cache';
      tile.group=this.commonBindGroup('draw',source,tile.uniform);tile.geometryGroup=this.geometryBinding(this.geometryInLayout,tile.record,source.colorMasks,tile.frame);this.colorTiles.add(tile);
      // Remove transferred textures from the workspace owners before reuse.
      const keep=new Set(tile.owned),input=this.activeInput,level=this.activeLevel;
      for(const [key,state]of this.inputSets)if(state===input)this.inputSets.delete(key);
      for(const [key,state]of this.levelSets)if(state===level)this.levelSets.delete(key);
      for(const r of [...input.textures,...this.workingResources(level)])if(!keep.has(r))this.release(r);
      this.activeInput=this.activeLevel=null;this.geometryRecord=null;this.geometryValid=false;this.voxelColor=null;Object.assign(this.rockWeather,this.emptyRock());this.bindGroups={};this.recordMemory();return tile;
    }finally{this._busy=false;}
  }
  releaseColorTile(tile){
    if(!tile||!this.colorTiles.has(tile))return;tile.retired=true;
    if(tile.users)return;
    for(const r of tile.owned)this.release(r);this.colorTiles.delete(tile);
  }
  trimColorTiles(enough=()=>false){for(const tile of this.colorTiles){if(enough())break;this.releaseColorTile(tile);}}
  async renderColorTile(tile,options=this.worldOptions){
    const result=await this.renderColorTiles([tile],options);return {canvas:result.canvas,pipelineKey:result.pipelineKey};
  }
  colorBatchSize(tiles){
    for(let n=Math.min(4,tiles.length);n>0;n--){
      const batch=tiles.slice(0,n),width=Math.max(...batch.map(t=>t.width)),height=Math.max(...batch.map(t=>t.height)),atlasWidth=batch.reduce((a,t)=>a+t.width,0),outWidth=batch.reduce((a,t)=>a+t.outWidth,0),outHeight=Math.max(...batch.map(t=>t.outHeight));
      const target=this.colorTargets.get(width+','+height),targetBytes=target&&this.resources.has(target)?0:width*height*4;
      if(Math.max(atlasWidth,outWidth,height,outHeight)>this.device.limits.maxTextureDimension2D)continue;
      const outputs=atlasWidth*height*4+outWidth*outHeight*4;
      if(this.residentBytes-this.outputBytes+this.reservedBytes+outputs+targetBytes<=this.budgetBytes)return n;
    }return 0;
  }
  // A small bounded color batch shares one completion wait and presentation
  // canvas. Every draw still reads its own immutable region and geometry.
  async renderColorTiles(tiles,options=this.worldOptions,view=null){
    if(this.busy)throw Error('The renderer is already rendering.');
    if(!tiles.length||tiles.length>4)throw Error('A color batch needs one to four tiles.');
    for(const tile of tiles)if(!this.colorTiles.has(tile)||tile.retired)throw new DOMException('The color record was evicted.','AbortError');
    const count=this.colorBatchSize(tiles);if(!count){this.trimColorTiles();throw new DOMException('The color output no longer fits.','AbortError');}tiles=tiles.slice(0,count);
    this._busy=true;for(const tile of tiles)tile.users++;
    try {
      await this.previousChunk;
      for(const tile of tiles)if(tile.retired)throw new DOMException('The color record was evicted.','AbortError');
      const width=Math.max(...tiles.map(t=>t.width)),height=Math.max(...tiles.map(t=>t.height)),key=width+','+height;
      let target=this.colorTargets.get(key);
      if(!target||!this.resources.has(target)){
        if(this.colorTargets.size>=3){const [old,resource]=this.colorTargets.entries().next().value;this.release(resource);this.colorTargets.delete(old);}
        await terrainAllocation(this.device,()=>{target=this.texture('cached color target',width,height,1,this.format,4,GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING);});
      }
      this.colorTargets.delete(key);this.colorTargets.set(key,target);
      this.syncWorld(options);
      // A record whose geometry inputs moved cannot be shaded again. Retire it with the refusal, so its tile
      // is planned as a full bake next frame instead of as the same color rerun forever.
      let needs=null;
      for(const tile of tiles){
        if(tile.retired)throw new DOMException('The color record was evicted.','AbortError');
        const delta=worldUniformDelta(tile.world,this.uniformData,this.layout,this.uniformStages);
        if(delta.stage&&delta.stage<'F'){needs??=delta.stage;this.releaseColorTile(tile);}
      }
      if(needs)throw new DOMException('The color record needs '+needs+'.','AbortError');
      // A material whose colors changed (an edit of stage F: sculpt.js setRendererMaterials) is generated again before it is drawn.
      this.syncMaterialCache();
      for(const tile of tiles){
        const cpu=tile.cpu.slice(0),skip=new Set([...PER_CHUNK_UNIFORMS,'weatherMaps','materialReady','transitionBody']),rock=this.layout.fields.get('rock');
        for(const [name,f]of this.layout.fields){
          if(skip.has(name)||name.startsWith('chunk')||name!=='rock'&&rock&&f.offset>=rock.offset&&f.offset<rock.offset+rock.count*rock.stride)continue;
          const bytes=f.kind==='struct'?f.count*f.stride:(f.count-1)*f.stride+f.width*4;new Uint8Array(cpu,f.offset,bytes).set(new Uint8Array(this.uniformData,f.offset,bytes));
        }
        // Seven availability flags belong to the GPU snapshot, not this CPU copy.
        let at=0;for(const offset of tile.gpuFlags?this.flagsPass.ranges:[]){if(offset>at)this.device.queue.writeBuffer(tile.uniform,at,cpu,at,offset-at);at=offset+4;}if(at<cpu.byteLength)this.device.queue.writeBuffer(tile.uniform,at,cpu,at,cpu.byteLength-at);
      }
      const atlasWidth=tiles.reduce((n,t)=>n+t.width,0),outWidth=tiles.reduce((n,t)=>n+t.outWidth,0),outHeight=Math.max(...tiles.map(t=>t.outHeight));
      if(this.canvas.width!==atlasWidth)this.canvas.width=atlasWidth;if(this.canvas.height!==height)this.canvas.height=height;
      if(this.outputCanvas.width!==outWidth)this.outputCanvas.width=outWidth;if(this.outputCanvas.height!==outHeight)this.outputCanvas.height=outHeight;
      this.outputBytes=atlasWidth*height*4+outWidth*outHeight*4;this.recordMemory();
      await this.outputPipelines();const pipeline=(await this.genericFor()).draw;   // before the canvas texture, which lasts only this task
      const encoder=this.device.createCommandEncoder({label:'cached tile colors'}),presentation=this.context.getCurrentTexture(),regions=[];let x=0,outX=0,slot=0;
      this.outputSize(width,height);
      for(const tile of tiles){
        const scissor=colorScissor(tile,view),r=tile.rect;
        this.encodeColor(encoder,pipeline,scissor,true,null,{record:tile.record,group:tile.group,masks:tile.source.colorMasks,target,geometryGroup:tile.geometryGroup});
        this.encodeOutput(encoder,target,presentation,{chunk:tile.cpu,offset:[x,0],width:tile.width,height:tile.height,slot:slot++});
        const fresh=r&&(scissor[2]!==tile.width||scissor[3]!==tile.height)?{x:r.x+scissor[0]*r.width/tile.width,y:r.y+scissor[1]*r.height/tile.height,width:scissor[2]*r.width/tile.width,height:scissor[3]*r.height/tile.height}:null;
        regions.push({x:outX,y:0,width:tile.outWidth,height:tile.outHeight,sourceX:x,tile,fresh});x+=tile.width;outX+=tile.outWidth;
      }
      this.device.queue.submit([encoder.finish()]);
      const copy=this.outputCanvas.getContext('2d');copy.imageSmoothingEnabled=true;copy.imageSmoothingQuality='high';
      for(const r of regions)copy.drawImage(this.canvas,r.sourceX,0,r.tile.width,r.tile.height,r.x,0,r.width,r.height);
      const completion=this.device.queue.onSubmittedWorkDone();this.previousChunk=completion;completion.then(()=>{this.completedChunk=completion;},()=>{});this.colorReruns+=tiles.length;
      return {canvas:this.outputCanvas,pipelineKey:this.specKey().key,regions};
    }finally{this._busy=false;for(const tile of tiles){tile.users--;if(tile.retired)this.releaseColorTile(tile);}}
  }
  // A reusable canvas is returned. Copy it before the next renderChunk; the
  // caller must count its retained bitmap/canvas bytes separately from stats.
  // H6b: options.feed (the GPU shape fields' buffers and the Time pass's, see sculpt.js gpuFeedSource) makes the chunk's textures by a compute pass
  // in place of the CPU read and `upload`; the request then carries no fields, only the chunk's rectangle.
  async renderChunk(request,{feed=null,scale=1,deferCompletion=false,preview=false,deferPipelines=false,fastRaster=false,pixelScale=scale,voxelScale=scale,...options}={}) {   // feed rides in the options so wrappers that forward (request, options) keep it
    if(this.disposed)throw new Error('nanolathe: chunk renderer is disposed');
    if(this.busy)throw new Error('nanolathe: chunk renderer is already rendering');
    this._busy=true;this.gpuFlags=false;   // set by a fed bake whose flags the GPU writes
    try {
      // Bound live GPU work without delaying the preceding image snapshot.
      // A queued shape edit can arrive while this wait yields to input.
      await this.olderChunk;
      const passes=feed?await feedPasses(this.device):null;   // nothing awaits between here and the feed pass's submit: the buffers it reads stay current
      this.size=request.worldSize??this.size;this.grid=request.worldGrid??this.grid;
      const region=this.requiredRegion(request),w=request.gridWidth??region.gridWidth,h=request.gridHeight??region.gridHeight;
      request={...request,gridWidth:w,gridHeight:h,gridOrigin:request.gridOrigin??region.gridOrigin};
      const planes=feed?new Array(feed.maskCount).fill(null):this.maskPlanes(request);this.maskPlaneCount=planes.length;this.maskLayers=Math.max(1,Math.ceil(planes.length/4));
      this.recommendedChunkSize=this.chunkSize();
      // A gesture's own previews (quarter level and coarser) shade one sample per image pixel instead of four: they are replaced within
      // a few frames, and the geometry pass was the largest part of each update.
      this.fastRaster=Boolean(fastRaster);
      const dimensions=await this.allocate(region,w,h,request.width,request.height,Boolean(feed),scale,pixelScale);
      if(feed)await this.feedFromGpu(request,region,dimensions,feed,passes);else this.upload(request,region,dimensions,planes);
      this.activeRegion=region;this.voxelScale=voxelScale;
      // A gesture's own preview may be shown before its voxel count is checked (VoxelSurface render); the result's late says if it was wrong.
      this.uncheckedPreview=Boolean(preview);
      // An export draws the world as saved: the Surface section's design view (hidden layers, its coverage preview) is set aside for its tiles,
      // and the view's world sync is left as it was (exportView).
      const view=request.exportArt?this.exportView():null;
      let result;
      try { result=await this.withPipelines(()=>super.draw({...options,exact:options.exact||Boolean(request.exportArt)}),{preview,defer:deferPipelines}); } finally { view?.(); }
      this.captureWorking();
      if(result.check)return {check:result.check};   // a checksum only (draw's digest.check): nothing drawn
      if(result.reused)return {reused:true,digest:result.digest,x:request.x,y:request.y,width:request.width,height:request.height,scale};   // the caller keeps its picture
      // A WebGPU presentation image expires at the next browser frame. Copy
      // synchronously before waiting for the queue, so the returned pixels live.
      const copy=this.outputCanvas.getContext('2d');copy.imageSmoothingEnabled=true;copy.imageSmoothingQuality='high';
      copy.drawImage(this.canvas,0,0,this.outputCanvas.width,this.outputCanvas.height);
      // Prepare the snapshot now; apply GPU backpressure at the next tile.
      // Canvas copying preserves command order and owns this image before reuse.
      const completion=this.device.queue.onSubmittedWorkDone();this.olderChunk=this.previousChunk;this.previousChunk=completion;
      completion.then(()=>{this.completedChunk=completion;},()=>{}); // Device errors are also reported by the renderer.
      if(!deferCompletion)await this.previousChunk;
      return {...result,canvas:this.outputCanvas,x:request.x,y:request.y,width:request.width,height:request.height,scale,outWidth:this.outputCanvas.width,outHeight:this.outputCanvas.height,exportArt:Boolean(request.exportArt),outputBytes:this.outputCanvas.width*this.outputCanvas.height*4,region,stats:{...this.stats(),busy:false}};
    } catch(error) {
      // A canceled stage can already own submitted work. The next tile must
      // drain it before recycling the working set, just as on success.
      const completion=this.device.queue.onSubmittedWorkDone();this.previousChunk=completion;
      completion.then(()=>{this.completedChunk=completion;},()=>{});throw error;
    } finally { this._busy=false;this.cpuWorkingBytes=0;this.fastRaster=false;this.uncheckedPreview=false; }   // a bake outside a chunk (timeBake, timeDraw) is never a gesture's
  }
  evict() {
    this.trimColorTiles();this.colorTargets.clear();this.voxel?.release();this.rockWeather?.clear();
    for(const [resource,entry] of [...this.resources])if(entry.kind==='working')this.release(resource);
    this.inputSets.clear();this.levelSets.clear();this.activeInput=this.activeLevel=null;
    for(const key of ['heightTexture','routeTexture','gridTexture','maskTexture','colorMaskTexture','fieldsTexture','voxelColor'])this[key]=null;
    this.bindGroups={};this.canvas.width=1;this.canvas.height=1;if(this.outputCanvas){this.outputCanvas.width=1;this.outputCanvas.height=1;}this.outputBytes=8;this.evictions++;
  }
  dispose() {
    if(this.disposed)return;this.disposed=true;for(const resource of [...this.resources.keys()])this.release(resource);this.feedDummy?.destroy();
    this.context?.unconfigure();this.device?.destroy();if(this.outputCanvas){this.outputCanvas.width=0;this.outputCanvas.height=0;}
    this.outputBytes=0;this.fixedBytes=0;this.cpuWorkingBytes=0;this.uniformData=null;this.uniformView=null;
  }
}
