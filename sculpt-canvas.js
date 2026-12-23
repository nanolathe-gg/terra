import {createTerrainBudget,TerrainMemoryError,TERRAIN_BUDGET_MAX,deviceMemory} from './sculpt-memory.js';
import {createPreviewFields,createPreviewLattice,planPreviewBlocks,previewQuality,previewPixels,createPreviewLoad} from './sculpt-preview.js';
import {selectionGeometry,selectionTransform,hitSelection,drawSelection} from './sculpt-selection.js';
import {landformElevation,landformGround} from './sculpt-shape-presets.js';
import {TerrainRenderer} from './sculpt-renderer.js';
import {drawMapBounds,sampleField,cornerHeight,footprintApron,cellHeights,cellHeightTiles} from './sculpt-map.js';
import {mountMapExport} from './sculpt-export.js';
import {mountMapFeatures} from './sculpt-features.js';
import {mountPassability} from './sculpt-passability-view.js';
import {pagedBudget,VIEW_CANVASES} from './sculpt-scene.js';
import {CELL,createCells,claimCells,dropCells,staleCells,cellGrid,maskRects,maskBounds,coverRects,splitRect} from './sculpt-view-cells.js';
import {warmShapePipelines,feedPasses} from './sculpt-gpu-fields.js';
import {erosionOf} from './sculpt-erosion.js';
const $=id=>document.getElementById(id),MB=1024*1024;
const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
const tick=()=>new Promise(resolve=>requestAnimationFrame(resolve));
const intersects=(a,b)=>a.x<b.x+b.width && b.x<a.x+a.width && a.y<b.y+b.height && b.y<a.y+a.height;
const number=(q,key,fallback,min,max)=>clamp(Number(q.get(key))||fallback,min,max);

// The DOM scroll area describes the whole map; both displayed canvases cover
// only the viewport. Full-resolution images are expendable cache entries.

// The most output pixels of one final bake: at rest a view is about two of these, so input that arrives meanwhile waits for one of them, not
// for the whole view. While a gesture is held, and for the ground around the view, a bake is no larger than a 512 px square.
const FINAL_PIXELS=768*1024,HELD_PIXELS=512*512;
export async function mountMapCanvas({config,canvas,overlay,api,drawOptions}) {
  const map=config.map,query=new URLSearchParams(location.search),viewport=$('viewport'),stage=$('stage');
  config.maskKeys=api.maskKeys; config.gpuBudgetBytes=128*MB;
  const terrainBudget=createTerrainBudget({explicit:query.has('gpuMB')?number(query,'gpuMB',2048,128,TERRAIN_BUDGET_MAX):undefined,deviceMemory:deviceMemory().gb,memoryGuessed:deviceMemory().guessed,preference:api.terrainBudgetPreference?.(),save:value=>api.saveTerrainBudget?.(value)});terrainBudget.begin();addEventListener('pagehide',()=>terrainBudget.leave());
  let restarting=false, suspended=false;
  // decide: the budget's verdict (restart: one notch lower; lost: lower only when memory caused the loss), true when the page reloads.
  const restartForMemory=(why,decide=()=>terrainBudget.restart(why))=>{
    if(restarting)return true;
    // Never discard a live recipe when local saving is unavailable. During
    // startup there is no editable recipe yet; the existing save is retained.
    // The save may be a write still in flight (saved maps are in IndexedDB): the page reloads once it is done.
    const saved=api.saveForGpuRestart?.();if(!saved)return false;
    const failed=terrainBudget.mb;if(!decide())return false;
    restarting=true;
    const url=new URL(location.href);if(url.searchParams.has('gpuMB'))url.searchParams.set('gpuMB',failed);
    api.renderProgress?.(terrainBudget.mb<failed?'Restarting terrain with a smaller memory budget…':'Restarting terrain after the GPU was lost…');
    Promise.resolve(saved).then(ok=>{if(ok!==false)location.replace(url);else api.renderProgress?.('The GPU was lost and your map could not be saved in this browser. Use Save to keep it as a file, then reload.');});return true;
  };
  config.onDeviceLost=info=>restartForMemory('a lost GPU device',()=>terrainBudget.lost('a lost GPU device',{memory:/out of memory|\boom\b/i.test(info?.message??'')}));
  config.onMemoryPressure=()=>restartForMemory('a GPU allocation failure');
  // Start-up asks for every pipeline the first picture needs at once: the shape engines' and the feed's as soon as the device exists (while
  // the renderer's shaders load), the Time pass's and the output stage's once the renderer is made, the rock mask's at the first draw
  // (renderer.specialize). Each later request shares the build already under way.
  config.onDevice=device=>{warmShapePipelines(device);feedPasses(device).catch(()=>{});};
  const output=document.createElement('canvas'),renderer=await TerrainRenderer.createChunked(output,config);
  renderer.buildOutputPipelines().catch(()=>{});erosionOf(renderer).then(erosion=>erosion.mapsPipeline()).catch(()=>{});
  renderer.drawWhileCompiling=true;   // the view keeps a material's last picture while its new pipeline compiles (sculpt-material-cache.js)
  const g=canvas.getContext('2d'),ink=overlay.getContext('2d'),cache=new Map();
  // cache: the final pictures by place (cacheKey): Fit's tiles, each one bake, and the close view's sheets, whose cells hold the bakes in
  // `sources` (sculpt-view-cells.js). pictures(): every bake that is on hand.
  const sources=new Set(),dropSource=s=>{sources.delete(s);renderer.releaseColorTile(s.color);s.color=null;s.heightPatch=null;};
  const pictures=function*(){for(const e of cache.values())if(!e.cells)yield e;yield* sources;};
  const previewFields=createPreviewFields(renderer.device,api.previewScene);
  const previewLattice=createPreviewLattice(renderer.device,api.previewScene,()=>metrics());
  // The half-level draft reads the quarter level's lattice (its shape and its own coarse Time), so it follows a release without waiting for the
  // canonical pages' Time; the finals read those pages.
  const previewGridFor=(level,block)=>block&&level>=2&&previewLattice?previewLattice.grid(Math.max(level,4)):(config.worldGrid??config.grid);
  let previewReserved=false;
  let quality=previewQuality(api.previewQualityPreference?.());
  const qualityControl=$('preview-quality');qualityControl.value=quality;
  qualityControl.addEventListener('change',()=>{quality=previewQuality(qualityControl.value);api.savePreviewQuality?.(quality);previewRejects.clear();schedule();});
  const previewLoad=createPreviewLoad();
  const previewRaster=level=>{
    const fastRaster=interacting()&&level>=4*detailLevel(),automatic=(gesture?.previewQuality??quality)==='auto';
    const load=gesture&&fastRaster&&automatic&&level<=4*detailLevel()?previewLoad.scale:1;   // a gesture's own backoff; control edits stay sharp
    // A first Auto picture uses a coarser solid, then the normal one. Under
    // load both raster and solid back off without replacing the source lattice.
    const solid=fastRaster&&automatic?Math.max(load,gesture&&!(gesture.previewPictures>0)?2:1):1;
    return {fastRaster,pixelScale:fastRaster?level/4*(gesture?.previewPixels??(quality==='auto'?4:Number(quality)))*load:level,voxelScale:level*solid};
  };
  let weatheredView=true;
  try{weatheredView=localStorage.getItem('terraform-weathered-view')!=='false';}catch{}
  if(query.has('weatheredView'))weatheredView=query.get('weatheredView')!=='0';
  $('weathered-view-control').hidden=false;$('weathered-view').checked=weatheredView;
  const displayLevel=()=>overview?Math.max(1,2**Math.floor(Math.log2(1/scale))):1;
  // H26: above 100% the final image is baked at the screen's pixels (.5 up to 200%, .25 beyond), so the grain stays one texel per drawn pixel; only the
  // fed path takes a level. A level that does not fit the GPU budget lowers `finest` until the next budget change.
  let finest=.25;
  const detailLevel=()=>overview||!levels||!api.gpuFeedActive?.()?1:Math.max(finest,scale<=1?1:scale<=2?.5:.25);
  const detailBytes=level=>{const size=viewChunkSize();return(Math.ceil(canvas.width*level/size)+1)*(Math.ceil(canvas.height*level/size)+1)*(size/level)**2*4;};   // the most its view's tiles can hold
  const offLevel=(e,want)=>(e.scale??1)!==want&&(e.fed||want===1);   // an image not at the level wanted; a non-fed one cannot be at a finer level, so it stays
  const cacheKey=(rect,size=canonicalSize)=>[rect.x,rect.y,size,overview?'fit':weatheredView?'detail':'authored'].join(',');
  let gpuBudget=terrainBudget.mb*MB,heapBudget=number(query,'heapMB',1024,128,8192)*MB;
  const levels=query.get('levels')!=='0',levelsOverlay=query.get('levelsOverlay')==='1';   // H7b: levels 0 is the final-only canvas
  let dirtyMarks=0,retainedInvalidations=0;
  const interacting=()=>Boolean(gesture||api.previewActive?.());
  const pipelineWaits=new Map();
  let cacheBytes=0,peakGPU=0,peakHeap=0,peakAccountedHeap=0,evictions=0,bakes=0,reused=0,hits=0,rebakes=0,scale=1,overview=true,pending=false,drawing=false,rerun=false,serial=0,viewEpoch=0,busy=false,features,metadata,passability,canonicalSize=512,displaySize=256;
  let paintedView=-1,navigationTimer=null,activeBake=null,masksWarmed=false;
  // Only optional background work and hover detail wait for navigation to
  // settle. Visible terrain starts immediately, including during a held pan.
  const navigationDelay=180;
  const navigating=()=>Boolean(pan||touchNav||navigationPointer!==null||navigationTimer!==null);
  const bakedBefore=new Set(); let lastScroll=-Infinity,lastPresented=0,pendingStrokeTime=0,budgetUpdating=false;
  let heldSince=null,pan=null,touchNav=null,space=false,gesture=null,hover=null;
  const touches=new Map();   // the fingers down on the map (touchNavigation below), by pointer id
  const previewRejects=new Set();let previewRejectScope='';
  const DRAFT_LEAD=900;   // ms the whole map's Time pass yields to a shape edit's half-level draft
  const DRAFT_WAIT=3600;   // ms without input after which the finals start although the half-level draft has not arrived
  const blocks=new Map();let blockBytes=0,focus=null,lastInputAt=performance.now(),released=false,ladderTimer=null,fineSinceCoarse=false,finalizing=false,draftDue=false,gestureReady='';
  let hoveredNode=-1;
  let lastFrame=0,frameTimes=[],strokeTimes=[],resizePending=false;
  const coarse=new OffscreenCanvas(VIEW_CANVASES.overview,VIEW_CANVASES.overview),cg=coarse.getContext('2d');
  const panel=document.createElement('section'); panel.className='section files';
  panel.innerHTML=`<h3>Memory budgets</h3><label class="control" style="display:block">Terrain GPU budget (MiB)<input data-gpu type="number" min="128" max="${TERRAIN_BUDGET_MAX}" step="128" value="${gpuBudget/MB}"></label><label class="control" style="display:block">Page heap budget (MiB)<input data-heap type="number" min="128" max="8192" step="128" value="${heapBudget/MB}"></label><p class="small" data-memory></p>`;
  $('graphics-host').append(panel);
  $('minimap-host').innerHTML=`<canvas data-nav width="${VIEW_CANVASES.minimap}" height="${VIEW_CANVASES.minimap}" tabindex="0" aria-label="Minimap: drag to pan, or use arrow keys"></canvas>`;
  const find=s=>document.querySelector(s),navigatorCanvas=find('[data-nav]'),ng=navigatorCanvas.getContext('2d');
  // The scroll position, read when it can change (a scroll event, or position() after the editor scrolls) rather than at every state():
  // reading scrollLeft lays the page out whenever the status text changed, and the tile loop asks for state() hundreds of times a second.
  let scrollAt=null;
  const readScroll=()=>scrollAt=[viewport.scrollLeft,viewport.scrollTop];
  function state() { const [sx,sy]=scrollAt??readScroll(); return {x:sx/(scale||1),y:sy/(scale||1),width:canvas.width/(scale||1),height:canvas.height/(scale||1),scale,overview}; }
  const sourceSample=api.sample;
  function heightSample(x,y){for(const e of pictures()){const r=e.heightPatch;if(e.weathered===weatheredView&&r&&x>=r.gridOrigin[0]&&y>=r.gridOrigin[1]&&x<=r.gridOrigin[0]+(r.gridWidth-1)*r.gridSpacing&&y<=r.gridOrigin[1]+(r.gridHeight-1)*r.gridSpacing)return sampleField(r,x,y);}return null;}
  function visibleSample(x,y){return heightSample(x,y)??(weatheredView?sourceSample:api.sampleAuthored??sourceSample)(x,y);}
  function keepHeight(r){return {fields:{h:r.fields.h},gridWidth:r.gridWidth,gridHeight:r.gridHeight,gridSpacing:r.gridSpacing,gridOrigin:r.gridOrigin,bytes:r.fields.h.byteLength};}
  function fixedGPU(external=true) { return (external?(api.gpuBytes?.()??0)+blockBytes+(previewLattice?.bytes()??0):0)+(previewReserved?64*MB:0)+(canvas.width*canvas.height+overlay.width*overlay.height+coarse.width*coarse.height+navigatorCanvas.width*navigatorCanvas.height)*4+(features?.stats?.().imageBytes||0); }
  function steadyGPU() { return fixedGPU()-(api.gpuTransientBytes?.()??0); }   // what a bake budgets against: fixedGPU less the Time pass's memory, gone when the pass ends
  function gpuResident() { return renderer.stats().residentBytes+cacheBytes+fixedGPU(); }
  function ownedBytes(extra=[]){const buffers=new Set(api.residentBuffers?.()||[]);for(const e of pictures())if(e.heightPatch)buffers.add(e.heightPatch.fields.h.buffer);for(const a of extra)if(ArrayBuffer.isView(a))buffers.add(a.buffer);const r=renderer.stats();return [...buffers].reduce((n,b)=>n+b.byteLength,0)+r.cpuRetainedBytes+(r.cpuWorkingBytes??0)+(api.workingBytes?.()??0);}
  function fieldArrays(r){return [...Object.values(r.fields),...Object.values(r.weather??{}),r.materialField??r.material].filter(ArrayBuffer.isView);}
  // The page heap counts each byte once: our own arrays (ownedBytes), and the rest of the JS heap where the browser reports one. Chrome's usedJSHeapSize
  // already holds ArrayBuffers (measured in Chrome 157, with and without --enable-precise-memory-info; without it the figure lags by up to about two
  // seconds), so the rest is what it reports beyond our arrays. Safari and Firefox report none: the figure is our arrays alone.
  // Arrays let go under pressure (relieve) leave usedJSHeapSize only once they are collected; until then (a FinalizationRegistry says when) they are
  // not counted as the rest of the heap. Without that, the next check after an eviction saw them there and threw (measured, heapMB=256). Without
  // --enable-precise-memory-info Chrome's figure is a cached one that lags the collection (by up to about two seconds, measured): collected bytes
  // stay deducted until the figure changes from the one it showed when they were collected.
  let unreclaimed=0,collected=[];
  const reclaimed=typeof FinalizationRegistry==='function'?new FinalizationRegistry(bytes=>{unreclaimed-=bytes;collected.push({bytes,used:performance.memory?.usedJSHeapSize});}):null;
  const otherHeap=owned=>{const used=performance.memory?.usedJSHeapSize;if(!Number.isFinite(used))return 0;collected=collected.filter(c=>c.used===used);return Math.max(0,used-owned-unreclaimed-collected.reduce((n,c)=>n+c.bytes,0));};
  // Over the budget, the fields let go of what they can (api.evict: the spill's copies) and the tiles their height patches.
  function relieve(){const gone=new Set(api.evict?.()||[]);for(const e of pictures()){if(e.heightPatch)gone.add(e.heightPatch.fields.h.buffer);e.heightPatch=null;}if(reclaimed)for(const b of gone){unreclaimed+=b.byteLength;reclaimed.register(b,b.byteLength);}}
  function checkHeap(r,upload=0){const arrays=fieldArrays(r),owned=ownedBytes(arrays),other=otherHeap(owned);if(owned+other+upload>heapBudget){relieve();if(ownedBytes(arrays)+other+upload>heapBudget)throw new Error('The regional field and weather working set exceeds the JS memory budget.');}}
  api.checkMemory=(extra=0)=>{const m=metrics();if(m.accountedHeapBytes+extra>heapBudget){relieve();if(ownedBytes()+(passability?.stats().bytes||0)+m.otherHeapBytes+extra>heapBudget)throw new Error('The regional field and weather working set exceeds the JS memory budget.');}};
  function metrics() {
    const fields=api.stats?.()??{},render=renderer.stats(),heap=performance.memory?.usedJSHeapSize??0,gpu=gpuResident();
    const heightBytes=[...new Set([...pictures()].map(e=>e.heightPatch?.fields.h.buffer).filter(Boolean))].reduce((n,b)=>n+b.byteLength,0),owned=ownedBytes()+(passability?.stats().bytes||0),other=otherHeap(owned),accounted=owned+other;
    peakGPU=Math.max(peakGPU,gpu);peakHeap=Math.max(peakHeap,heap);peakAccountedHeap=Math.max(peakAccountedHeap,accounted);
    find('[data-memory]').textContent=`Terrain ${(gpu/MB).toFixed(1)} / ${gpuBudget/MB} MiB · heap ${(accounted/MB).toFixed(1)} / ${heapBudget/MB} MiB · ${cache.size} cached · ${evictions} evictions · ${canonicalSize}px bake${terrainBudget.reason?' · '+terrainBudget.reason:''}`;
    return {reusedBakes:reused,gpuBytes:gpu,peakGPUBytes:peakGPU,heapBytes:heap,peakHeapBytes:peakHeap,accountedHeapBytes:accounted,peakAccountedHeapBytes:peakAccountedHeap,ownedArrayBytes:owned,otherHeapBytes:other,gpuBudget,budgetReason:terrainBudget.reason,heapBudget,cacheBytes,heightBytes,cachedChunks:cache.size,previewQuality:quality,previewPixels:gesture?.previewPixels??null,previewLoad:previewLoad.stats(),previewBlocks:blocks.size,previewBlockBytes:blockBytes,preview:previewFields.stats(),previewLattice:previewLattice?.stats()??null,finalizing,dirtyChunks:[...cache.values()].filter(e=>e.cells?e.cells.source.some((s,i)=>s&&e.cells.stale[i]):e.dirty).length,finalBakes:sources.size,dirtyMarks,retainedInvalidations,evictions,bakes,hits,rebakes,levels:{quarter:[...cache.values()].filter(e=>(e.scale??1)>1).length,final:[...cache.values()].filter(e=>(e.scale??1)===1).length,quarterBytes:[...cache.values()].filter(e=>(e.scale??1)>1).reduce((n,e)=>n+e.bytes,0)},canonicalChunkSize:canonicalSize,displayChunkSize:viewChunkSize(),field:fields,renderer:render,strokeMilliseconds:strokeTimes.slice(),frameMilliseconds:frameTimes.slice()};
  }
  function remove(key) { const e=cache.get(key);if(!e)return;if(e.cells){dropCells(e.cells,dropSource);e.bitmap.width=e.bitmap.height=0;}else e.bitmap.close?.();cacheBytes-=e.bytes;cache.delete(key);evictions++; }
  // H6b: a bake from the GPU buffers records how many changes had been announced when it took them; it is still good if none announced since touched
  // its input (an edit elsewhere on the map, or a later move of the same stroke over other chunks, does not throw it away).
  const rev={B:0,C:0,D:0,E:0,F:0},changeLog=[];let lastInput=null;
  // The shape rectangles edited since the view was last all final (none after a change with no rectangle). Previews use it; finals never do.
  // A Time result's rectangle does not widen it: on a paged map that is the stale pages, far more ground than the edit weathers.
  let editRect=null,editWide=false;
  // A preview redraws the surroundings of an edit, not every tile whose inputs reach it: a tile reads terrain up to 628 px away for shadows,
  // stones and tall ground, but an edit moves few pixels beyond its own bounds (measured on a hill stroke: 23 px). The margins cover the
  // edit's own projection at the map's tallest ground and its near shading; a far shadow waits for the tile's final. Final tiles keep the
  // full input test (changed()).
  function editSurroundings(rect){
    const up=Math.ceil(renderer.reaches().projection[1])+32,side=48,down=48,x=Math.floor((rect.x-side)/16)*16,y=Math.floor((rect.y-up)/16)*16;
    return {x,y,width:Math.ceil((rect.x+rect.width+side-x)/16)*16,height:Math.ceil((rect.y+rect.height+down-y)/16)*16};
  }
  // own: the picture came from the preview lattice, which has its own Time, so the canonical Time's result (a refinement) does not stale it.
  function changedSince(at,input,through='F',own=false){return changeLog.length>=256&&changeLog[0].serial>at+1||changeLog.some(c=>c.serial>at&&c.stage<=through&&!(own&&c.refinement)&&(!c.rect||intersects(c.rect,input)));}
  function cancelBake(input=false){if(!input||!activeBake?.finishOnInput)activeBake?.controller.abort();}
  function changed({stage=null,rect=null,refinement=false,world=rect===null&&!refinement,fields=[],channels=[],input=true,kind=null}={}) {
    if(stage!==null&&!'ABCDEF'.includes(stage))throw Error('Unknown dirty stage '+stage);
    let tiles=0;
    if(stage){
      cancelBake(true);if(stage==='A'&&!refinement)previewFields.invalidate(rect);
      api.renderProgress?.('Updating terrain…',true);
      if(!refinement){lastInputAt=performance.now();released=false;if(stage==='A'&&2*detailLevel()>=2)draftDue=true;}
      serial++;if(world)for(const s of new Set([stage,...fields.map(f=>f.stage),...channels.map(c=>c.stage)]))if(s in rev)rev[s]++;
      changeLog.push({serial,stage,rect,refinement});if(changeLog.length>256)changeLog.shift();
      if(!rect){editWide=true;editRect=null;}
      else if(stage==='A'&&!editWide){const a=editRect,x=a?Math.min(a.x,rect.x):rect.x,y=a?Math.min(a.y,rect.y):rect.y;editRect={x,y,width:(a?Math.max(a.x+a.width,rect.x+rect.width):rect.x+rect.width)-x,height:(a?Math.max(a.y+a.height,rect.y+rect.height):rect.y+rect.height)-y};}
      for(const e of cache.values())if(!(refinement&&(e.fit||e.weathered===false))&&(e.cells||!rect||intersects(rect,e.input??e))){
        let hit=!e.cells,fresh=!e.cells&&!e.dirty;
        if(e.cells)staleCells(e.cells,rect,(source,now)=>{hit=true;fresh||=now;if(stage<='E'&&source.color!==undefined){renderer.releaseColorTile(source.color);source.color=source.finalCostMs=source.finalCostBudget=null;}});
        else e.dirty=true;
        if(fresh){dirtyMarks++;tiles++;}if(hit)retainedInvalidations++;
      }
      for(const e of blocks.values())if(!(refinement&&e.lattice)&&(!rect||intersects(rect,e.input??e))){if(stage<='E'){renderer.releaseColorTile(e.color);e.color=null;}e.dirty=true;}
      // Inputs invalidate metadata, not retained pixels. Replaying unchanged
      // tiles here competes with the new Time/draw work; results and camera
      // changes request their own composition.
      if(!refinement)configureChunks();
      coarseColour=true;features?.groundChanged?.(rect);schedule();
    }
    const record={serial,rev:{...rev},stage,rect:rect?{...rect}:null,fields,channels,tiles,kind};
    // A repeated value still returns a no-op for the input bench. Keep the last
    // actual edit for the pending bake plan: clearing F here forces full bakes.
    if(input&&stage)lastInput=record;
    return record;
  }
  function trimTo(limit,protectVisible=false){limit=Math.max(0,limit);const v=state();for(const[key,e]of cache)if(cacheBytes>limit&&!intersects(e,v))remove(key);if(protectVisible&&cacheBytes>limit)throw Error("The preview cannot fit beside the visible final images.");while(cacheBytes>limit&&cache.size)remove(cache.keys().next().value);}
  function reservePreview(){
    if(!finalizing)return;
    finalizing=false;api.fitGpuBudget?.();
  }
  function configureChunks() {
    if(budgetUpdating)return;budgetUpdating=true;
    try {
      renderer.trimColorTiles(()=>renderer.colorBytes<=colorReserve());reservePreview();
      // Keep the export's fixed trial: 128 MiB less room for its own output image. The view uses the actual budget below. The bake lattice
      // depends on neither the GPU fields nor the view: the window's canvases and the feature images are counted against the actual budget
      // (fixedGPU), and counted here they left a 4K window with many ground features no room for any tile, so every stroke threw.
      // A size that cannot be probed keeps the last one: the bake's own allocation reports a real shortage.
      const probe=(size,...args)=>{try{return renderer.chunkSize(...args);}catch(error){console.warn(error.message);return size;}};
      finest=.25;canonicalSize=Math.min(512,probe(canonicalSize,undefined,128*MB,512*512*8));
      // The export lattice may change with its fixed trial, but retained view
      // images keep their own 256 px grid. Only an actual budget shortage can
      // lower that grid; a knob changing the export's size never empties it.
      trimTo(gpuBudget-fixedGPU()-renderer.stats().retainedBytes-32*MB);
      // Neighbouring tiles rebuild the same voxels round their edges (a 256 px tile's solid covers about twice its area), so a larger view
      // tile bakes the same pixels with less of that overlap. Below 1024 MiB the working set of a 512 px tile is too large a share.
      const viewTile=gpuBudget>=1024*MB?512:256,nextDisplay=probe(displaySize,viewTile,gpuBudget,fixedGPU()+cacheBytes+viewTile*viewTile*8);
      if(nextDisplay!==displaySize){for(const key of cache.keys())remove(key);displaySize=nextDisplay;}
      // A knob may arrive during the voxel allocation readback. Its textures
      // must survive until that bake returns; bake() sets the next budget too.
      if(!renderer.busy)renderer.setBudget(gpuBudget,fixedGPU()+cacheBytes+Math.max(canonicalSize,displaySize)**2*8);
    }finally{budgetUpdating=false;}
  }
  async function region(request,options,signal,weather=true) {
    const required=renderer.requiredRegion(request,options),read=!weather&&api.readAuthored?api.readAuthored:api.readAsync??api.read;let r=await read(required,signal);signal?.throwIfAborted();
    // A covering CPU read may include an extra sample at a fractional boundary.
    // Upload the canonical requested lattice, keeping texture sizes stable.
    const step=r.gridSpacing,dx=Math.round((required.gridOrigin[0]-r.gridOrigin[0])/step),dy=Math.round((required.gridOrigin[1]-r.gridOrigin[1])/step),w=required.gridWidth,h=required.gridHeight;
    if(dx||dy||w!==r.gridWidth||h!==r.gridHeight){
      const cut=(a,n=1)=>{if(!a)return a;const out=new a.constructor(w*h*n);for(let y=0;y<h;y++)out.set(a.subarray(((y+dy)*r.gridWidth+dx)*n,((y+dy)*r.gridWidth+dx+w)*n),y*w*n);return out;};
      const fields=Object.fromEntries(Object.entries(r.fields).map(([k,a])=>[k,ArrayBuffer.isView(a)?cut(a):a])),weather=r.weather?Object.fromEntries(Object.entries(r.weather).map(([k,a])=>[k,cut(a)])):undefined,materialField=cut(r.materialField??r.material,4);
      const arrays=new Set([...Object.values(fields),...Object.values(weather??{}),materialField].filter(ArrayBuffer.isView));r={...r,fields,weather,materialField,gridOrigin:required.gridOrigin,gridWidth:w,gridHeight:h,maskPlanes:api.maskKeys.map(k=>fields[k]),bytes:[...arrays].reduce((sum,a)=>sum+a.byteLength,0)};
    }
    return {...request,...r,fields:r.fields,material:r.materialField??r.material,gridOrigin:r.gridOrigin,gridSpacing:r.gridSpacing,gridWidth:r.gridWidth,gridHeight:r.gridHeight,worldSize:config.worldSize??config.size,worldGrid:config.worldGrid??config.grid};
  }
  function chunkSize() { return canonicalSize; }
  // View tiles stay on one grid beside the export's canonical bake lattice.
  function viewChunkSize() { return displaySize; }
  // Let optional whole-map work yield until the camera has its requested
  // images. A failed/paused render must not starve background work forever.
  function foregroundPending() {
    if(busy)return false;
    if(navigating())return true;
    if(!drawing&&!pending&&!ladderTimer&&!pipelineWaits.size)return false;
    if(!overview)return staleGround(state()).grid.count>0;
    const v=state(),level=displayLevel(),size=256*level;
    for(let y=Math.max(0,Math.floor(v.y/size))*size;y<Math.min(map.height,v.y+v.height);y+=size)for(let x=Math.max(0,Math.floor(v.x/size))*size;x<Math.min(map.width,v.x+v.width);x+=size){
      const e=cache.get(cacheKey({x,y},size));if(!e||e.dirty||e.weathered&&!(e.weatherRevB>=rev.B)||(level<2?offLevel(e,level):(e.scale??1)>level))return true;
    }
    return false;
  }
  // Display levels use the same chunk pipeline; blocks copy its reusable output
  // synchronously, while final tiles and export keep immutable bitmaps.
  // The inputs of the whole visible view on a block's lattice, joined with the block's own: the preview lattice's window (bake()).
  function latticeWindow(planned,request,options){
    const v=state(),x=Math.max(0,Math.floor(v.x/64)*64),y=Math.max(0,Math.floor(v.y/64)*64),x1=Math.min(map.width,Math.ceil((v.x+v.width)/64)*64),y1=Math.min(map.height,Math.ceil((v.y+v.height)/64)*64);
    if(x1<=x||y1<=y)return planned;
    const c=renderer.requiredRegion({...request,x,y,width:x1-x,height:y1-y},options),sp=planned.gridSpacing,end=r=>[r.gridOrigin[0]+(r.gridWidth-1)*sp,r.gridOrigin[1]+(r.gridHeight-1)*sp],a=end(planned),b=end(c);
    const gx=Math.min(planned.gridOrigin[0],c.gridOrigin[0]),gy=Math.min(planned.gridOrigin[1],c.gridOrigin[1]);
    return {...planned,gridOrigin:[gx,gy],gridWidth:Math.round((Math.max(a[0],b[0])-gx)/sp)+1,gridHeight:Math.round((Math.max(a[1],b[1])-gy)/sp)+1};
  }
  // The lattice window a gesture in this view begins with (latticeWindow of the view's own rectangle, at the gesture's preview level).
  function gestureWindow(){
    const v=state(),x=Math.max(0,Math.floor(v.x/64)*64),y=Math.max(0,Math.floor(v.y/64)*64),x1=Math.min(map.width,Math.ceil((v.x+v.width)/64)*64),y1=Math.min(map.height,Math.ceil((v.y+v.height)/64)*64);
    if(x1<=x||y1<=y)return null;
    const options=drawOptions?.()??api.drawOptions?.()??{},request={x,y,width:x1-x,height:y1-y,exportArt:false,worldSize:config.worldSize??config.size,worldGrid:previewGridFor(4*detailLevel(),true)};
    return latticeWindow(renderer.requiredRegion(request,options),request,options);
  }
  // A gesture's first picture reads the lattice's Time result for its view. At rest after an edit or on new ground that result is the
  // resting picture's own; over ground whose final tiles were kept nothing has made it, so it is made here once the view is quiet,
  // and the press does not wait for it (155 ms on an 8x8 map's view). The shape buffers go back afterwards (trim).
  async function readyGesture(region,signal,stale){
    try{await previewLattice.feed(region,{weather:true,signal,stale});}
    finally{if(finalizing&&!interacting())previewLattice.trim();}
  }
  // The checksum a final bake's cells can be kept under: prior's, when nothing world-wide changed since it in the stages after the fields
  // (C: bake to F: palette). The checksum holds the inputs, settings and specialization, not the material textures, palette or tables a
  // world change regenerates.
  const keepable=(prior,scale,weathered)=>prior?.fed&&prior.count>0&&typeof prior.digest==='string'&&prior.scale===scale&&prior.weathered===weathered&&!prior.block&&['C','D','E','F'].every(k=>prior.rev?.[k]===rev[k])?prior.digest:null;
  // check: nothing is drawn. The inputs of prior's own rectangle are compared with its checksum, and {pending} comes back without waiting for
  // the GPU: a promise of the entry its pixels now stand for, or null when they changed.
  // read: a pixel read's bake (inspectNow), which may come between a frame's previews without starting the view's final refinement.
  // compose(picture, entry): takes the pixels straight from the renderer's canvas (composeFinal), in place of a bitmap of the bake's own.
  async function bake(rect,exportArt=false,signal,stale=null,scale=1,fit=false,block=false,prior=null,check=false,raster={pixelScale:scale,fastRaster:false},read=false,compose=null) {
    // Wait before preparing fields, too: a queued tile must not start a costly
    // paged replay for a viewport that has moved while the GPU was occupied.
    // One tile's GPU work may still run: this tile prepares beside it (the queue keeps their order), and the wait bounds the GPU work in flight.
    await renderer.olderChunk;
    // The completed voxel solid is rebuilt every draw. Release it before page
    // preparation and Time allocate their working sets, rather than afterward.
    renderer.voxel.clear();
    if(previewLattice&&!exportArt&&!block&&!fit&&!read&&!interacting()&&!finalizing){
      // The immutable preview picture remains visible; its source and future
      // refinement working sets no longer need to displace canonical pages.
      // The lattice's Time result is kept (trim): the next gesture begins with it instead of running the lattice's Time before its first picture.
      finalizing=true;previewLattice.trim();api.fitGpuBudget?.();
    }
    const costAt=performance.now(),costBudget=gpuBudget;
    signal?.throwIfAborted();
    if(stale?.())throw new DOMException('The view changed under a queued bake.','AbortError');
    const readWeather=exportArt||weatheredView,lattice=block&&scale>=2?previewLattice:null,sourceSerial=serial,sourceRev={...rev},pixel=raster.pixelScale;
    const options=drawOptions?.()??api.drawOptions?.()??{},request={...rect,exportArt,worldSize:config.worldSize??config.size,worldGrid:fit?512:previewGridFor(scale,block)};
    // H6b: with the GPU fields on, the chunk's textures are made from the fields' buffers; no CPU read, no upload, no height patch kept.
    if(!exportArt)api.renderProgress?.('Shaping terrain…');
    const planned=renderer.requiredRegion(request,options),estimateBefore=renderer.estimate(planned,rect.width,rect.height,api.maskKeys.length,scale,raster);let latticeRegion=planned;
    if(lattice){
      const copyBytes=Math.ceil(rect.width/pixel)*Math.ceil(rect.height/pixel)*8,visible=[...cache.values()].filter(e=>intersects(e,state())).reduce((n,e)=>n+e.bytes,0);
      // The lattice's window covers the whole view's inputs, not this block's: the block grows with a gesture, and each new window ran
      // the lattice's Time again in the middle of the drag (40-50 ms, six times in a 40-move stroke). At rest it is the same window, so the
      // Time result made for the resting picture is the one the next gesture begins with. Where it does not fit beside the visible tiles,
      // the block's own window serves.
      const wide=latticeWindow(planned,request,options),wideExtra=wide===planned?0:lattice.plan(wide,readWeather,true).additionalBytes;
      latticeRegion=wide!==planned&&visible<=gpuBudget-steadyGPU()-estimateBefore.retainedBytes-estimateBefore.workingBytes-wideExtra-copyBytes?wide:planned;
      const extra=lattice.plan(latticeRegion,readWeather,interacting()).additionalBytes,room=()=>gpuBudget-steadyGPU()-estimateBefore.retainedBytes-estimateBefore.workingBytes-extra-copyBytes;
      // Input can change the graph while the preceding GPU submission drains.
      // Reclaim/replan against that graph before allocating its source.
      if(visible>room())api.releaseGpuStaging?.();
      if(visible>room()){previewRejects.add(previewSignature(rect,scale,planned,estimateBefore));if(previewRejects.size>128)previewRejects.delete(previewRejects.values().next().value);const error=Error('Preview source grew; replan at the current budget.');error.name='PreviewReplan';throw error;}
      trimTo(room(),true);
      // This is a transient source reservation, not a canonical tile-size probe.
      if(renderer.stats().residentBytes+steadyGPU()+cacheBytes+extra+copyBytes>gpuBudget)renderer.evict();
      api.fitGpuBudget?.();
    }else if(previewLattice&&previewLattice.bytes()&&estimateBefore.retainedBytes+estimateBefore.workingBytes+steadyGPU()+cacheBytes+Math.max(0,previewLattice.stats().peakBytes-previewLattice.bytes())>gpuBudget){
      // Keep an idle source only if it could refresh beside canonical work.
      // Its immutable image survives giving the buffers back to final tiles.
      previewLattice.trim();
    }
    const feed=fit?await previewFields.feed():lattice?await lattice.feed(latticeRegion,{weather:readWeather,signal,stale,deferTime:interacting()}):await api.gpuFeedSource?.(signal,() => renderer.requiredRegion(request,options),{weather:readWeather});   // H5b: a paged map prepares the pages under the chunk's lattice
    if(!exportArt)api.renderProgress?.('Rendering surface…');
    if(feed)try{
      signal?.throwIfAborted();
      if(stale?.())throw new DOMException('The scene changed under a queued bake.','AbortError');
      // Warm the scheduled focus source while its final pipeline compiles.
      // Its pages stay cached after the lease is released. Direct readers
      // and export still complete their requested bake.
      if(!exportArt&&!block&&!fit&&stale&&pipelineWaits.has(renderer.specKey().key))return null;
      const required=renderer.requiredRegion(request,options),estimate=renderer.estimate(required,rect.width,rect.height,feed.maskCount,scale,raster),ow=Math.ceil(rect.width/pixel),oh=Math.ceil(rect.height/pixel),copyBytes=ow*oh*4+(compose?newSheetBytes(rect,scale):ow*oh*4),room=gpuBudget-steadyGPU()-estimate.retainedBytes-estimate.workingBytes-copyBytes;
      // A level whose view does not fit beside the bake would have each tile evict the last, and every repaint would bake them all again.
      if(scale<1&&room<detailBytes(scale))throw new Error(`nanolathe: a view at level ${scale} needs more of GPU memory than the budget leaves`);
      // Cold page preparation may grow residency after the pure plan. Replan
      // before allocating, preserving every visible final image.
      if(block&&[...cache.values()].filter(e=>intersects(e,state())).reduce((n,e)=>n+e.bytes,0)>room){previewRejects.add(previewSignature(rect,scale,required,estimate));if(previewRejects.size>128)previewRejects.delete(previewRejects.values().next().value);const error=Error('Preview page residency grew; replan at the current budget.');error.name='PreviewReplan';throw error;}
      // The same holds for a final: one that would put out the picture on screen is planned again in smaller rectangles (planFinals), down to
      // the size where the view itself is what does not fit.
      if((compose||check)&&visibleBytes()>room){
        if(check)return null;
        if(rect.width*rect.height>256*256){capFinals(ow*oh/2);const error=Error('A final bake grew; replan at the current budget.');error.name='PreviewReplan';throw error;}
      }
      trimTo(room,block);
      renderer.setBudget(gpuBudget,steadyGPU()+cacheBytes+copyBytes);signal?.throwIfAborted();
      const measureFinal=!exportArt&&!block&&!fit&&scale===detailLevel()&&!api.previewActive?.()&&(!api.canExport||api.canExport());
      const view=!exportArt&&!block&&!fit,reuse=check?keepable(prior,scale,readWeather):null;
      if(check&&!reuse)return null;
      const atSerial=lattice?sourceSerial:serial,atRev=lattice?sourceRev:{...rev};
      const result=await renderer.renderChunk(request,{...options,quality:'full',feed,scale,signal,stale,preview:block,...raster,deferPipelines:!exportArt,deferCompletion:!fit&&!exportArt,digest:view?{reuse,check}:null});
      const entryFor=bitmap=>({...rect,bitmap,bytes:ow*oh*4,digest:null,scale,pixel,fit,lattice:Boolean(lattice),weathered:readWeather,fed:true,serial:atSerial,rev:atRev,shapeRev:feed.revision,pipelineKey:result.pipelineKey,weatherRevB:fit?null:feed.weatherRevB,level:scale,apron:renderer.inputApron(request),color:null,input:{x:required.gridOrigin[0],y:required.gridOrigin[1],width:(required.gridWidth-1)*required.gridSpacing,height:(required.gridHeight-1)*required.gridSpacing},heightPatch:null,late:block?result.late??null:null});
      if(check)return {pending:result.check.then(d=>{if(d!==reuse)return null;reused++;metrics();return entryFor(null);},()=>null)};
      bakes++;
      const bitmap=compose?null:block?new OffscreenCanvas(ow,oh):await createImageBitmap(result.canvas,0,0,ow,oh,{colorSpaceConversion:'none'});
      if(block)bitmap.getContext('2d').drawImage(result.canvas,0,0,ow,oh);
      const entry=entryFor(bitmap);
      // The checksum arrives after the GPU work; until then the picture cannot be kept on a later check.
      Promise.resolve(result.digest).then(d=>{entry.digest=d??null;},()=>{});
      // The cost is kept as a 512 px square's, whatever the bake's size.
      if(measureFinal)renderer.previousChunk.then(()=>{if(!changedSince(atSerial,entry.input,'E')){entry.finalCostMs=(performance.now()-costAt)*Math.min(1,512*512/(ow*oh));entry.finalCostBudget=costBudget;}},()=>{});
      compose?.(result.canvas,entry);
      const key=rect.x+','+rect.y+','+canonicalSize+','+scale;if(bakedBefore.has(key))rebakes++;if(bakedBefore.size>=4096)bakedBefore.clear();bakedBefore.add(key);metrics();return entry;
    }finally{feed.release?.();}
    const fields=await region(request,options,signal,readWeather);
    // H7 2b: the scene changed while this bake waited for its fields; its image would be dropped, so it never reaches the GPU.
    if(stale?.())throw new DOMException('The scene changed under a queued bake.','AbortError');
    const required=renderer.requiredRegion(request,options),estimate=renderer.estimate({...required,gridWidth:fields.gridWidth,gridHeight:fields.gridHeight},rect.width,rect.height,fields.maskPlanes?.length??api.maskKeys.length);
    checkHeap(fields,estimate.cpuPeakBytes);
    const copyBytes=rect.width*rect.height*4+(compose?newSheetBytes(rect,1):rect.width*rect.height*4);trimTo(gpuBudget-steadyGPU()-estimate.retainedBytes-estimate.workingBytes-copyBytes);
    renderer.setBudget(gpuBudget,steadyGPU()+cacheBytes+copyBytes);signal?.throwIfAborted();
    const atSerial=serial,atRev={...rev},result=await renderer.renderChunk(fields,{...options,quality:'full',signal,stale,deferPipelines:!exportArt,deferCompletion:!exportArt});bakes++;
    const bitmap=compose?null:await createImageBitmap(result.canvas,0,0,rect.width,rect.height,{colorSpaceConversion:'none'}),entry={...rect,bitmap,bytes:rect.width*rect.height*4,scale:1,apron:renderer.inputApron(request),color:null,weathered:readWeather,serial:atSerial,rev:atRev,shapeRev:fields.revision,weatherRevB:fields.weatherRevB??(readWeather?-1:atRev.B),level:1,input:{x:fields.gridOrigin[0],y:fields.gridOrigin[1],width:(fields.gridWidth-1)*fields.gridSpacing,height:(fields.gridHeight-1)*fields.gridSpacing},heightPatch:keepHeight(fields)};
    compose?.(result.canvas,entry);
    const key=rect.x+','+rect.y+','+canonicalSize;if(bakedBefore.has(key))rebakes++;if(bakedBefore.size>=4096)bakedBefore.clear();bakedBefore.add(key);metrics();return entry;
  }
  // H7 2a: the overview is sampled once per edit, over the edit's dirty rectangle only, in slices that leave the frame free.
  // A 4 x 4 lattice of the 128 x 128 points (the same points the full overview samples) comes first and fills its blocks, so a
  // picture exists after ~1k samples; the rest follow when the page is idle. Heights are kept apart from colours: a colour or
  // weather change recolours without sampling (the overview shows authored heights, which weather never touches).
  const CW=coarse.width,CH=coarse.height,coarseH=new Float32Array(CW*CH),coarseHave=new Uint8Array(CW*CH),coarseQueued=new Uint8Array(CW*CH),coarseFirst=[],coarseRest=[];
  let coarseColour=true;
  function markCoarse(rect=null) {
    const wx=x=>x/(CW-1)*(map.width-1),wy=y=>y/(CH-1)*(map.height-1),px=map.width/(CW-1),py=map.height/(CH-1);
    for(let y=0;y<CH;y++)for(let x=0;x<CW;x++){
      const i=y*CW+x;if(coarseQueued[i])continue;
      if(rect&&(wx(x)<rect.x-px||wx(x)>rect.x+rect.width+px||wy(y)<rect.y-py||wy(y)>rect.y+rect.height+py))continue;
      coarseQueued[i]=1;((x&3)===0&&(y&3)===0?coarseFirst:coarseRest).push(i);
    }
  }
  function stepCoarse(budget) {
    const start=performance.now(),sample=api.sampleAuthored??api.sample;let did=false;
    for(const queue of [coarseFirst,coarseRest]){
      while(queue.length&&performance.now()-start<budget){
        const i=queue.pop(),x=i%CW,y=(i/CW)|0;coarseQueued[i]=0;
        const h=sample(x/(CW-1)*(map.width-1),y/(CH-1)*(map.height-1));coarseH[i]=h;coarseHave[i]=1;did=true;
        if((x&3)===0&&(y&3)===0)for(let dy=0;dy<4&&y+dy<CH;dy++)for(let dx=0;dx<4&&x+dx<CW;dx++){const j=i+dy*CW+dx;if(!coarseHave[j])coarseH[j]=h;}
      }
      if(queue.length)break;
    }
    if(did)coarseColour=true;return coarseFirst.length+coarseRest.length>0;
  }
  markCoarse();
  function drawCoarse(terrain=true) {
    // Sample in slices, but never during a gesture: the overview is stale under the edit and refreshes on release.
    if(!gesture&&!navigating()&&coarseFirst.length+coarseRest.length&&stepCoarse(3))schedule();
    if(coarseColour) {
      const image=cg.createImageData(coarse.width,coarse.height),base=config.baseHeight,sea=config.seaLevel,mean=renderer.means?.ground||[.2,.3,.15];
      for(let y=0;y<coarse.height;y++)for(let x=0;x<coarse.width;x++) {
        const i0=y*coarse.width+x,h=coarseH[i0],i=i0*4,wet=h<sea,shade=clamp(.8+(h-base)*.005,.3,1.5),water=config.water?.shallowRGB||[42,87,130];
        for (let c=0;c<3;c++) image.data[i+c]=wet?water[c]:mean[c]*255*shade; image.data[i+3]=255;
      }
      cg.putImageData(image,0,0);coarseColour=false;
    }
    const v=state(); if(terrain){g.imageSmoothingEnabled=false;g.drawImage(coarse,v.x/map.width*coarse.width,v.y/map.height*coarse.height,v.width/map.width*coarse.width,v.height/map.height*coarse.height,0,0,canvas.width,canvas.height);}
    ng.imageSmoothingEnabled=false; ng.drawImage(coarse,0,0,navigatorCanvas.width,navigatorCanvas.height); ng.strokeStyle='#fff0a0'; ng.lineWidth=1; ng.strokeRect(v.x/map.width*200+.5,v.y/map.height*200+.5,Math.min(200,v.width/map.width*200),Math.min(200,v.height/map.height*200));
  }
  let overlayFrame=null;
  function requestOverlay(){if(overlayFrame===null)overlayFrame=requestAnimationFrame(()=>{overlayFrame=null;overlays();});}
  function overlays() {
    if(overlayFrame!==null){cancelAnimationFrame(overlayFrame);overlayFrame=null;}
    const v=state(); ink.setTransform(1,0,0,1,0,0); ink.clearRect(0,0,overlay.width,overlay.height); ink.save(); ink.scale(scale,scale); ink.translate(-v.x,-v.y);
    passability?.draw(ink,v,scale);
    // Map-coordinate height cells; this guide is only an overlay, never art.
    if($('tile-grid').checked){
      const step=scale>=.5?16:128,x0=Math.max(0,Math.floor(v.x/step)*step),x1=Math.min(map.width,v.x+v.width),y0=Math.max(0,Math.floor(v.y/step)*step),y1=Math.min(map.height,v.y+v.height);
      ink.lineWidth=1/scale;
      for(let x=x0;x<=x1;x+=step){ink.strokeStyle=x%128===0?'#d4ebd45c':'#c1dfcd24';ink.beginPath();ink.moveTo(x,y0);ink.lineTo(x,y1);ink.stroke();}
      for(let y=y0;y<=y1;y+=step){ink.strokeStyle=y%128===0?'#d4ebd45c':'#c1dfcd24';ink.beginPath();ink.moveTo(x0,y);ink.lineTo(x1,y);ink.stroke();}
    }
    drawMapBounds(ink,map,config,navigating()?coarseSample:api.sampleAuthored??sourceSample,v); features?.draw(ink,v);
    if(!navigating()&&api.currentTool()==='move'&&!features?.active){
      const members=api.selectedShapes?.()||[];
      if(hoveredNode>=0&&hoveredNode!==api.selection()&&!members.includes(hoveredNode))drawSelection(ink,geometry(hoveredNode),{label:api.selectionLabel(hoveredNode),hover:true});
      for(const i of members)if(i!==api.selection())drawSelection(ink,geometry(i),{member:true});
      drawSelection(ink,geometry(api.selection()),{label:api.selectionLabel(api.selection()),pathMode:api.pathEditing?.()||api.drawMode?.()==='add',point:api.pathSelection?.(),activePath:api.pathIndex?.()});
    }
    // H27: a landform's section picked on its along-the-path canvas, marked across the path (also while the drawing tool keeps the shape just drawn).
    if(!navigating()&&!features?.active){const mark=api.sectionMark?.();if(mark){const a=project(mark.a),b=project(mark.b);ink.save();ink.strokeStyle='#ffd27a';ink.lineWidth=2.5/scale;ink.beginPath();ink.moveTo(a.x,a.y);ink.lineTo(b.x,b.y);ink.stroke();ink.restore();}}
    if (!navigating() && hover && !features?.active && !api.picking?.() && (api.currentTool()!=='move'||api.drawMode?.()==='add')) { ink.strokeStyle='#b8eef3'; ink.lineWidth=1/scale; ink.beginPath(); ink.arc(hover[0],hover[1]-(Math.max(config.seaLevel,visibleSample(...hover))-config.baseHeight)/2,Number($('diameter').value)/2,0,Math.PI*2); ink.stroke(); }
    // H7b: ?levelsOverlay=1 marks each shown chunk with its level: orange Q for a quarter image, green F for a final one.
    if(levelsOverlay)for(const e of cache.values())if(intersects(e,v)){const q=(e.scale??1)>1;ink.strokeStyle=q?'#ff9a3c':'#7dff7d';ink.lineWidth=2/scale;ink.strokeRect(e.x+1/scale,e.y+1/scale,e.width-2/scale,e.height-2/scale);ink.fillStyle=ink.strokeStyle;ink.font=`${16/scale}px monospace`;ink.fillText(q?'Q':'F',e.x+8/scale,e.y+20/scale);}
    ink.restore();
  }
  function coarseSample(x,y) { return coarseH[Math.round(clamp(y/(map.height-1),0,1)*(CH-1))*CW+Math.round(clamp(x/(map.width-1),0,1)*(CW-1))]; }
  // A tile's edges snap to whole canvas pixels. At a fractional offset (a fractional scroll on a 2x screen, or a zoom that is not
  // a whole number) two neighboring tiles each cover only part of their shared pixel, and the coarse picture underneath showed
  // through as a 1 px line. Neighbors round the same edge the same way, so they meet exactly.
  // ---- the close view's sheets and their cells (sculpt-view-cells.js)
  const sheetSpan=(x,span)=>Math.min(viewChunkSize(),span-x);
  function eachSheet(rect,fn){const size=viewChunkSize();for(let y=Math.max(0,Math.floor(rect.y/size)*size);y<Math.min(map.height,rect.y+rect.height);y+=size)for(let x=Math.max(0,Math.floor(rect.x/size)*size);x<Math.min(map.width,rect.x+rect.width);x+=size)fn(x,y,cacheKey({x,y},size));}
  const meet=(a,b)=>{const x=Math.max(a.x,b.x),y=Math.max(a.y,b.y);return {x,y,width:Math.min(a.x+a.width,b.x+b.width)-x,height:Math.min(a.y+a.height,b.y+b.height)-y};};
  const visibleBytes=(v=state())=>{let n=0;for(const e of cache.values())if(intersects(e,v))n+=e.bytes;return n;};
  function newSheetBytes(rect,k){let n=0;eachSheet(rect,(x,y,key)=>{if(cache.get(key)?.scale!==k)n+=Math.ceil(sheetSpan(x,map.width)/k)*Math.ceil(sheetSpan(y,map.height)/k)*4;});return n;}
  // The mask of the cells over area for which test(sheet or undefined, cell index, x, y) holds.
  function maskOver(area,test,grow=0){
    const grid=cellGrid(area,map,grow),all={x:grid.x,y:grid.y,width:grid.nx*CELL,height:grid.ny*CELL};
    eachSheet(all,(sx,sy,key)=>{
      const e=cache.get(key),nx=Math.ceil(sheetSpan(sx,map.width)/CELL),x1=Math.min(sx+sheetSpan(sx,map.width),all.x+all.width),y1=Math.min(sy+sheetSpan(sy,map.height),all.y+all.height);
      for(let y=Math.max(sy,all.y);y<y1;y+=CELL)for(let x=Math.max(sx,all.x);x<x1;x+=CELL)if(test(e,(y-sy)/CELL*nx+(x-sx)/CELL,x,y)){grid.mask[(y-all.y)/CELL*grid.nx+(x-all.x)/CELL]=1;grid.count++;}
    });
    return grid;
  }
  // Whether a cell shows the map as it is now, at the level the zoom asks for.
  function cellCurrent(){const level=detailLevel(),B=rev.B;return (e,i)=>{const s=e?.cells.source[i];return Boolean(s)&&!e.cells.stale[i]&&!offLevel(s,level)&&(!s.weathered||s.weatherRevB>=B);};}
  // The cells in view that a final still owes, and the bakes that last drew them ({source: the oldest change a stale cell of it was drawn at}; null for
  // ground never drawn). Below 100% a drawn pixel is filtered from its neighbors', so the cells around the view count too.
  function staleGround(area,grow=0){
    const current=cellCurrent(),owners=new Map();
    const grid=maskOver(area,(e,i)=>{if(current(e,i))return false;const s=e?.cells.source[i]??null,at=s?e.cells.serial[i]:-1;owners.set(s,Math.min(owners.get(s)??at,at));return true;},grow+(scale<1?CELL:0));
    return {grid,owners};
  }
  // The sheet at (x, y) at level k. One at another level hands its picture over, scaled, until the new pixels replace it cell by cell.
  function sheetFor(key,x,y,k){
    const old=cache.get(key);if(old?.scale===k)return old;
    const width=sheetSpan(x,map.width),height=sheetSpan(y,map.height),bitmap=new OffscreenCanvas(Math.ceil(width/k),Math.ceil(height/k)),picture=bitmap.getContext('2d');
    if(old){picture.drawImage(old.bitmap,0,0,bitmap.width,bitmap.height);old.bitmap.width=old.bitmap.height=0;cacheBytes-=old.bytes;cache.delete(key);}
    picture.imageSmoothingEnabled=false;
    const e={x,y,width,height,bitmap,picture,bytes:bitmap.width*bitmap.height*4,scale:k,weathered:weatheredView,fed:true,cells:old?.cells??createCells(x,y,width,height)};
    cache.set(key,e);cacheBytes+=e.bytes;return e;
  }
  // What changed since the source's cells were read from is stale again.
  function restale(source,since){
    const log=changeLog.length>=256&&changeLog[0].serial>since+1?[{rect:null}]:changeLog.filter(c=>c.serial>since);
    if(log.length)eachSheet(source,(x,y,key)=>{const e=cache.get(key);if(e)for(const c of log)staleCells(e.cells,c.rect,undefined,source);});
  }
  // A final bake's pixels go into the sheets under it. A bake that ends after the view went to Fit or changed its weathering is dropped.
  function composeFinal(picture,source){
    source.count=0;if(overview||source.weathered!==weatheredView)return;
    const k=source.scale;
    eachSheet(source,(x,y,key)=>{
      const e=sheetFor(key,x,y,k),r=meet(e,source);
      if(source.finalCostMs==null){const prior=[...new Set(e.cells.source)].find(s=>s&&s.finalCostBudget===gpuBudget&&s.scale===k&&!changedSince(s.serial,source.input,'E'));if(prior){source.finalCostMs=prior.finalCostMs;source.finalCostBudget=prior.finalCostBudget;}}
      e.picture.drawImage(picture,(r.x-source.x)/k,(r.y-source.y)/k,r.width/k,r.height/k,(r.x-e.x)/k,(r.y-e.y)/k,r.width/k,r.height/k);
      claimCells(e.cells,r,source,source.serial,dropSource);
    });
    sources.add(source);restale(source,source.serial);
  }
  // A color-only redraw of a bake (renderColorTiles' region): the cells it still owns, within the part the redraw covered.
  function recolor(picture,source,region,at,revs,pipelineKey){
    const fresh=region.fresh??source,kx=region.width/source.width,ky=region.height/source.height;
    eachSheet(fresh,(x,y,key)=>{
      const e=cache.get(key);if(!e)return;
      const own=maskOver(meet(e,fresh),(f,i)=>f===e&&e.cells.source[i]===source);
      for(const r of maskRects(own)){
        e.picture.drawImage(picture,region.x+(r.x-source.x)*kx,region.y+(r.y-source.y)*ky,r.width*kx,r.height*ky,(r.x-e.x)/e.scale,(r.y-e.y)/e.scale,r.width/e.scale,r.height/e.scale);
        claimCells(e.cells,r,source,at);
      }
    });
    Object.assign(source,{serial:at,rev:revs,digest:null,pipelineKey});restale(source,at);
  }
  // A source whose inputs check the same as when it was drawn: every cell it owns shows the map as it is now.
  function keepSource(source,now){
    Object.assign(source,{serial:now.serial,rev:now.rev,shapeRev:now.shapeRev,weatherRevB:now.weatherRevB});renderer.releaseColorTile(source.color);source.color=null;
    eachSheet(source,(x,y,key)=>{const c=cache.get(key)?.cells;if(c)for(let i=0;i<c.source.length;i++)if(c.source[i]===source){c.stale[i]=0;c.serial[i]=now.serial;}});
    restale(source,now.serial);
  }
  // Where a preview block shows: not over cells whose final is current or was drawn after it.
  function blockClips(e,v){
    const current=cellCurrent(),area=meet(meet(e,v),{x:0,y:0,width:map.width,height:map.height});if(area.width<=0||area.height<=0)return [];
    return maskRects(maskOver(area,(f,i)=>{const s=f?.cells.source[i];return !(s&&(!e.weathered||s.weatherRevB>=e.weatherRevB)&&(current(f,i)||f.cells.serial[i]>=e.serial));})).map(r=>meet(r,area));
  }
  // A sheet's current cells in view; null when that is all of them, so nothing needs clipping.
  function currentClips(e,v){const current=cellCurrent(),area=meet(e,v),grid=maskOver(area,current);return grid.count===grid.mask.length?null:maskRects(grid);}
  function paint(entry,v=state(),clips=entry.block?blockClips(entry,v):null) {
    const k=entry.pixel??entry.scale??1,x0=Math.round((entry.x-v.x)*scale),y0=Math.round((entry.y-v.y)*scale),x1=Math.round((entry.x+entry.bitmap.width*k-v.x)*scale),y1=Math.round((entry.y+entry.bitmap.height*k-v.y)*scale);
    entry.paintedClips=clips;
    if(clips){if(!clips.length)return;g.save();g.beginPath();for(const r of clips)g.rect(Math.round((r.x-v.x)*scale),Math.round((r.y-v.y)*scale),Math.round((r.x+r.width-v.x)*scale)-Math.round((r.x-v.x)*scale),Math.round((r.y+r.height-v.y)*scale)-Math.round((r.y-v.y)*scale));g.clip();}
    g.imageSmoothingEnabled=scale<1||k*scale<1;g.imageSmoothingQuality='high';g.drawImage(entry.bitmap,x0,y0,x1-x0,y1-y0);
    if(clips)g.restore();
  }
  // The final bakes for a mask of stale cells: rectangles round them, cut where one would pass `limit` output pixels, the budget beside the
  // pictures on screen, the device's sizes, or the pages a map's fields can hold at once.
  let finalCap=Infinity,finalScope='';
  const capFinals=pixels=>{finalCap=Math.min(finalCap,pixels);};
  function planFinals(grid,limit){
    const k=detailLevel(),scope=[gpuBudget,displaySize,k].join(',');if(scope!==finalScope){finalScope=scope;finalCap=Infinity;}
    const options=drawOptions?.()??api.drawOptions?.()??{},shown=visibleBytes(),base=steadyGPU(),cap=Math.min(limit,finalCap),out=[];
    const fits=rect=>{
      const pixels=rect.width*rect.height/(k*k);if(pixels>cap)return false;
      const q=renderer.requiredRegion({...rect,worldSize:config.worldSize??config.size,worldGrid:config.worldGrid??config.grid},options),e=renderer.estimate(q,rect.width,rect.height,api.maskKeys.length,k);
      return renderer.withinLimits(q,rect.width,rect.height,k,e)&&e.retainedBytes+e.workingBytes+base+shown+newSheetBytes(rect,k)+pixels*4<=gpuBudget&&(api.feedFits?.(q)??true);
    };
    // Where not even one cell fits beside the view, the sheets on screen are what must give way, as a tile at a time.
    for(const rect of coverRects(grid))out.push(...splitRect(rect,fits)??splitRect(rect,r=>r.width<=256&&r.height<=256));
    return out;
  }
  const blockKey=(r,level)=>[r.x,r.y,r.width,r.height,level,weatheredView].join(',');
  function dropBlocks(predicate=()=>true){for(const [key,e]of blocks)if(predicate(e)){renderer.releaseColorTile(e.color);blockBytes-=e.bytes;blocks.delete(key);}}
  function wakeLadder(delay){clearTimeout(ladderTimer);ladderTimer=setTimeout(()=>{ladderTimer=null;schedule();},Math.max(0,delay));}
  function previewSignature(r,level,q,e){return [r.x,r.y,r.width,r.height,level,...q.gridOrigin,q.gridWidth,q.gridHeight,q.fieldsX,q.fieldsY,q.fieldsWidth,q.fieldsHeight,e.workingBytes].join(',');}
  function previewCost(rect,level,options=drawOptions?.()??api.drawOptions?.()??{},visibleBytes=[...cache.values()].filter(e=>intersects(e,state())).reduce((n,e)=>n+e.bytes,0)){
    const raster=previewRaster(level),request={...rect,worldSize:config.worldSize??config.size,worldGrid:previewGridFor(level,true)},required=renderer.requiredRegion(request,options),estimate=renderer.estimate(required,rect.width,rect.height,api.maskKeys.length,level,raster),source=level>=4?previewLattice?.plan(required,weatheredView,interacting()).additionalBytes??0:0;
    return {required,estimate,total:estimate.retainedBytes+estimate.workingBytes+source+fixedGPU()+visibleBytes+Math.ceil(rect.width/raster.pixelScale)*Math.ceil(rect.height/raster.pixelScale)*8};
  }
  function releasePreviewMemory(area,level){
    if(!previewLattice||level<4)return;
    const whole=planPreviewBlocks(area,map,()=>true)[0];
    if(whole&&previewCost(whole,level).total>gpuBudget)api.releaseGpuStaging?.();
  }
  function previewPlan(area,level){
    const scope=[viewEpoch,gpuBudget,displaySize].join(',');
    if(scope!==previewRejectScope){previewRejects.clear();previewRejectScope=scope;}
    // An immutable current picture needs no source working set. In particular,
    // a retained 8 px answer survives the later 4 px source allocation.
    const current=[...blocks.values()].find(e=>e.level===level&&blockCurrent(e)&&e.x<=area.x&&e.y<=area.y&&e.x+e.width>=area.x+area.width&&e.y+e.height>=area.y+area.height);
    if(current)return [{x:current.x,y:current.y,width:current.width,height:current.height}];
    reservePreview();releasePreviewMemory(area,level);
    const options=drawOptions?.()??api.drawOptions?.()??{},visibleBytes=[...cache.values()].filter(e=>intersects(e,state())).reduce((n,e)=>n+e.bytes,0);
    return planPreviewBlocks(area,map,rect=>{const {required,estimate,total}=previewCost(rect,level,options,visibleBytes);
      return !previewRejects.has(previewSignature(rect,level,required,estimate))&&total<=gpuBudget&&estimate.geometryRecord<=renderer.device.limits.maxStorageBufferBindingSize;
    });
  }
  function coversView(e,v){return e.x<=v.x&&e.y<=v.y&&e.x+e.width>=Math.min(map.width,v.x+v.width)&&e.y+e.height>=Math.min(map.height,v.y+v.height);}
  function colorInputCurrent(e){return e?.color&&!e.color.retired&&!changedSince(e.color.serial,e.input,'E',e.lattice)&&e.weathered===weatheredView&&(!e.weathered||e.weatherRevB>=rev.B);}
  function colorCurrent(e){return colorInputCurrent(e)&&!offLevel(e,detailLevel());}
  async function retainColor(entry){
    const v=state();if(overview||!entry.fed||(!entry.block&&entry.scale!==detailLevel()||entry.block&&entry.scale!==4*detailLevel())||!intersects(entry,v)||changedSince(entry.serial,entry.input,'E'))return;
    const limit=colorReserve();if(!limit)return;
    const cost=renderer.colorTileBytes(),at=focus??[v.x+v.width/2,v.y+v.height/2],distance=e=>e.block?-1:Math.hypot(e.x+e.width/2-at[0],e.y+e.height/2-at[1]);
    if(cost>limit)return;
    for(const e of [...sources].filter(e=>e.color).sort((a,b)=>distance(b)-distance(a))){if(renderer.colorBytes+cost<=limit)break;if(distance(e)<=distance(entry))return;renderer.releaseColorTile(e.color);e.color=null;}
    if(renderer.colorBytes+cost>limit)return;
    const tile=await renderer.retainColorTile();if(tile){tile.serial=entry.serial;tile.block=Boolean(entry.block);tile.rect={x:entry.x,y:entry.y,width:entry.width,height:entry.height};if(changedSince(entry.serial,entry.input,'E'))renderer.releaseColorTile(tile);else entry.color=tile;}
  }
  function blockCurrent(e){return e&&!e.dirty&&!changedSince(e.serial,e.input,'F',e.lattice)&&e.weathered===weatheredView&&(!e.weathered||e.weatherRevB>=rev.B);}
  function presentView() {
    const repaint=paintedView!==viewEpoch||cache.size===0;
    drawCoarse(repaint);
    if(repaint){
      const v=state(),size=overview?256*displayLevel():viewChunkSize();
      // Fit images are useful at every zoom. Keep them underneath close-view
      // tiles so newly exposed terrain has a picture without another GPU job.
      if(!overview)for(const e of [...cache.values()].filter(e=>e.fit&&intersects(e,v)).sort((a,b)=>b.scale-a.scale))paint(e,v);
      if(!overview)eachSheet(v,(x,y,key)=>{const e=cache.get(key);if(e){hits++;cache.delete(key);cache.set(key,e);}});   // the sheets in view are let go last
      const shown=[...cache].filter(([key,e])=>key===cacheKey(e,size)&&intersects(e,v)).map(([,e])=>e);
      for(const e of shown)paint(e,v);
      if(!overview){
        const over=[...blocks.values()].filter(e=>e.weathered===weatheredView&&intersects(e,v)).sort((a,b)=>a.serial-b.serial||b.level-a.level);
        for(const e of over)paint(e,v);
        if(over.length)for(const e of shown)paint(e,v,currentClips(e,v));
      }
      paintedView=viewEpoch;presented(false);
    }
    overlays();
  }
  // Finished finals go on screen at the latest camera position. Their sheets are painted whole, so what was filtered from ground that had no
  // picture yet is drawn again. sweep: a color redraw of the whole view, which no newer preview covers.
  function showFinals(done,sweep=false){
    const v=state(),seen=overview?[]:done.filter(e=>e.count>0&&intersects(e,v));if(!seen.length)return;
    const current=cellCurrent(),whole=paintedView===viewEpoch&&(sweep||seen.every(e=>maskOver(meet(e,v),(f,i)=>f?.cells.source[i]===e&&!current(f,i)).count===0));
    if(!whole){paintedView=-1;presentView();}
    else{
      const sheets=new Map();for(const e of seen)eachSheet(meet(e,v),(x,y,key)=>{const sheet=cache.get(key);if(sheet)sheets.set(key,sheet);});
      for(const e of sheets.values())paint(e,v,sweep?null:currentClips(e,v));
      overlays();
    }
    presented();
  }
  function presented(fresh=true) {
    api.presented?.(fresh);   // fresh: a newly drawn tile or block is on screen, not only retained ones repainted
    if(fresh&&!masksWarmed){masksWarmed=true;renderer.warmRockMasks();}   // the other rock mask's pipelines, after the first picture
    const now=performance.now();if(lastPresented&&now-lastScroll<300&&now-lastPresented<3000){frameTimes.push(now-lastPresented);if(frameTimes.length>1024)frameTimes.shift();}lastPresented=now;
    // Exercise the refinement working sets before clearing the crash note.
    if(fresh&&!foregroundPending()&&(!api.canExport||api.canExport()))terrainBudget.settled();
    if(fresh&&pendingStrokeTime){strokeTimes.push(now-pendingStrokeTime);if(strokeTimes.length>256)strokeTimes.shift();pendingStrokeTime=0;}
  }
  function watchPipelines(key,ready){
    if(pipelineWaits.has(key))return;
    pipelineWaits.set(key,ready);
    ready.then(()=>{pipelineWaits.delete(key);schedule();},error=>{pipelineWaits.delete(key);if(!renderer.recovering){console.error(error);$('error').hidden=false;$('error').textContent=error.message;}});
  }
  async function frame() {
    pending=false;if(suspended)return;let rendering=false;const renderStart=performance.now();
    if(!interacting())previewLattice?.rest();
    try {
      // Presentation never waits for terrain generation. This path only copies
      // retained images while a chunk's fields, GPU work or snapshot are pending.
      if(drawing){if(paintedView!==viewEpoch)presentView();else if(passability?.active)overlays();rerun=true;return;}
      presentView();
      drawing=rendering=true;
      const delta=renderer.syncWorld(drawOptions?.()??api.drawOptions?.()??{});
      if(delta.stage)changed(delta);
      // H7 2b: while the Time pass is running, a bake would read the unweathered height and be redone when the weather lands.
      // The pass is submitted first (it starts with the edit) and chunks wait for it, for at most 8 s so a failed pass cannot hide the map.
      const weatherPending=weatheredView&&api.canExport&&!api.canExport()&&!interacting()&&!features?.busy;
      if(weatherPending){heldSince??=performance.now();}else heldSince=null;
      const holding=weatherPending&&performance.now()-heldSince<8000;
      if(holding){api.renderProgress?.('Weathering terrain…');setTimeout(schedule,100);}
      if(!busy){
        if(overview&&!previewReserved){previewReserved=true;api.fitGpuBudget?.();}
        const v=state(),jobs=[],token=serial,viewToken=viewEpoch;
        const previewing=interacting(),quiet=performance.now()-lastInputAt,at=focus??[v.x+v.width/2,v.y+v.height/2],levelsOn=levels&&api.gpuFeedActive?.();
        // Time edits get an 8 px first view, then the existing 4/2/final ladder.
        const coarseLevel=(previewLattice&&lastInput?.stage==='B'?8:4)*detailLevel();
        dropBlocks(e=>!intersects(e,v));
        for(const e of sources)if(e.color&&(!intersects(e,v)||e.color.retired)){renderer.releaseColorTile(e.color);e.color=null;}
        const dist=r=>Math.hypot(r.x+r.width/2-at[0],r.y+r.height/2-at[1]);
        // Fit bakes whole tiles of the display level, and the ring around them.
        const size=256*displayLevel();
        if(overview){
          for(let y=Math.max(0,Math.floor(v.y/size)-1)*size;y<Math.min(map.height,v.y+v.height+size);y+=size)for(let x=Math.max(0,Math.floor(v.x/size)-1)*size;x<Math.min(map.width,v.x+v.width+size);x+=size)jobs.push({x,y,width:Math.min(size,map.width-x),height:Math.min(size,map.height-y)});
          jobs.sort((a,b)=>intersects(b,v)-intersects(a,v)||dist(a)-dist(b));
        }
        const around=viewChunkSize(),near={x:v.x-around,y:v.y-around,width:v.width+around*2,height:v.height+around*2};for(const e of pictures())if(!intersects(e,near))e.heightPatch=null;
        // Finals start with the ground around the edit and work outward: what visibly changed is final first.
        const editNear=editRect&&!editWide?editSurroundings(editRect):null;
        const editCore=editNear?{x:editRect.x-32,y:editRect.y-32,width:editRect.width+64,height:editRect.height+64}:null,editTier=r=>!editNear||!intersects(r,v)?0:intersects(r,editCore)?2:intersects(r,editNear)?1:0;
        // From the focus, walk neighboring rectangles. Radial order alternates opposite sides of the view and repeatedly
        // evicts the six-page Time working set on a low-memory map.
        const walk=rects=>{
          rects.sort((a,b)=>dist(a)-dist(b));
          for(let i=1;i<rects.length;i++){const p=rects[i-1],distance=r=>Math.hypot(r.x+r.width/2-p.x-p.width/2,r.y+r.height/2-p.y-p.height/2);let best=i;for(let j=i+1;j<rects.length;j++)if(distance(rects[j])<distance(rects[best]))best=j;const [next]=rects.splice(best,1);rects.splice(i,0,next);}
          return rects.sort((a,b)=>editTier(b)-editTier(a));
        };
        const plan=[],ground=overview?null:staleGround(v),stale=overview||ground.grid.count>0;
        let owners=ground?.owners??new Map();   // the bakes behind the planned cells
        if(!stale){editRect=null;editWide=false;draftDue=false;}
        const colorJobs=lastInput?.stage==='F'&&!holding?[...owners.keys()].filter(e=>e&&colorCurrent(e)).sort((a,b)=>owners.get(a)-owners.get(b)||dist(a)-dist(b)):[];
        // With complete F coverage, refresh the oldest native picture first.
        // A coarse overpaint on every input would erase that progress; partial
        // caches still need its immediate answer for uncovered ground.
        const allColor=Boolean(colorJobs.length&&colorJobs.length===owners.size);
        // A partial cache gets one fast tile, then yields to the whole-view
        // preview. Repeated input must not starve uncovered ground behind F.
        const colorViewCurrent=[...blocks.values()].some(e=>e.level===coarseLevel&&blockCurrent(e)&&coversView(e,v));
        const colorBlock=stale&&lastInput?.stage==='F'&&!holding?[...blocks.values()].find(e=>colorInputCurrent(e)&&!blockCurrent(e)&&coversView(e,v)):null;
        if(colorBlock&&!allColor)plan.push({rect:{x:colorBlock.x,y:colorBlock.y,width:colorBlock.width,height:colorBlock.height},want:colorBlock.level,block:true});
        else if(colorJobs.length&&(allColor||!fineSinceCoarse||colorViewCurrent))for(const source of colorJobs.slice(0,allColor||colorViewCurrent?undefined:1))plan.push({rect:source,want:detailLevel(),color:source});
        else if(overview)for(const rect of jobs)plan.push({rect,want:displayLevel()});
        else if(!levelsOn){
          const ring=staleGround(v,around);owners=ring.owners;
          for(const rect of [...walk(planFinals(ground.grid,FINAL_PIXELS)),...walk(planFinals(ring.grid,HELD_PIXELS))])plan.push({rect,want:1,final:true});
        }else if(stale){
          // Outside the edit's surroundings the retained final tiles stay on screen; with none retained there, the whole stale area is previewed.
          const level=detailLevel(),current=cellCurrent(),bounds=maskBounds(maskOver(v,(e,i)=>!current(e,i))),clipped=bounds?meet(bounds,v):{x:v.x,y:v.y,width:0,height:0};   // empty: only the cells around the view are owed
          const previews=level=>bounds?previewPlan(previewArea,level).sort((a,b)=>dist(a)-dist(b)):[];
          const nearX=editNear?Math.max(editNear.x,clipped.x):0,nearY=editNear?Math.max(editNear.y,clipped.y):0;
          const nearArea=editNear?{x:nearX,y:nearY,width:Math.min(editNear.x+editNear.width,clipped.x+clipped.width)-nearX,height:Math.min(editNear.y+editNear.height,clipped.y+clipped.height)-nearY}:null;
          const bare=nearArea&&maskOver(v,(e,i,x,y)=>{const s=e?.cells.source[i];return !(s&&!offLevel(s,level))&&!current(e,i)&&!intersects({x,y,width:CELL,height:CELL},nearArea);}).count>0;
          const previewArea=nearArea&&nearArea.width>0&&nearArea.height>0&&!bare?nearArea:clipped;
          // Lock the unsplit edit's resolution before budgeting or awaiting GPU work.
          if(gesture&&gesture.previewPixels==null){gesture.previewQuality=quality;gesture.previewPixels=previewPixels(quality,previewArea,detailLevel());gesture.previewPictures=0;previewLoad.reset();}
          const coarse=previews(coarseLevel);
          const coarseReady=coarse.every(r=>blockCurrent(blocks.get(blockKey(r,coarseLevel))));
          // F leaves geometry and Time unchanged. Reuse only measured costs
          // from completed final tiles on this same budget and display level.
          const fineReady=lastInput?.stage==='F'&&(!api.canExport||api.canExport())&&[...owners.keys()].every(e=>e&&Number.isFinite(e.finalCostMs)&&e.finalCostBudget===gpuBudget&&!offLevel(e,level));
          const cheapFinal=fineReady&&[...owners.keys()].sort((a,b)=>dist(a)-dist(b))[0].finalCostMs<=50&&!(previewing&&renderer.colorBytes);
          const priorCoarse=coarse.length===1?blocks.get(blockKey(coarse[0],coarseLevel)):null;
          const fineBeforeCoarse=cheapFinal&&!fineSinceCoarse&&priorCoarse&&!changedSince(priorCoarse.serial,priorCoarse.input,'E')&&priorCoarse.weathered===weatheredView&&priorCoarse.weatherRevB>=rev.B&&renderer.specCache.has(renderer.specKey().key);
          if(coarseReady){const keep=new Set(coarse.map(r=>blockKey(r,coarseLevel)));dropBlocks(e=>e.level===coarseLevel&&!keep.has(blockKey(e,e.level)));}
          if(!coarseReady){
            if(fineBeforeCoarse)plan.push({rect:walk(planFinals(ground.grid,HELD_PIXELS))[0],want:level,final:true,fineTurn:true});
            for(const rect of coarse)plan.push({rect,want:coarseLevel,block:true});
          }
          else if(released||quiet>=100||cheapFinal){
            // Cheap color finals preserve useful work during a drag. A paged
            // export-ready flag alone cannot certify new shape/Time pages.
            const middle=coarseLevel>4*detailLevel()?previews(4*level):[];
            if(middle.some(r=>!blockCurrent(blocks.get(blockKey(r,4*detailLevel()))))){
              for(const rect of middle)plan.push({rect,want:4*detailLevel(),block:true});
            }else{
              // The half-level picture covers the stale ground first: one block of the view, read from the preview lattice (its own Time), so it
              // does not wait for the canonical pages. The finals follow as soon as it is current; an edit that arrives meanwhile stops them
              // at the tile in flight. Finals already measured as cheap (a color edit over kept records) do not wait for it.
              // Zoomed in past 100% the half-level picture is a canonical block as costly as the finals it would precede, so there the finals
              // go without it.
              const draftOn=2*detailLevel()>=2,draft=previews(2*level),draftReady=draft.every(r=>blockCurrent(blocks.get(blockKey(r,2*detailLevel()))));
              // A draft that cannot be made (no room for it, or its weather still pending) does not hold the finals back for good.
              if(draftReady)draftDue=false;
              const settled=fineReady&&(quiet>=100||cheapFinal),finalNow=settled||(released||quiet>=250)&&(!draftOn||draftReady||quiet>=DRAFT_WAIT);
              // Whole-map feeds retain old Time while a refresh is pending.
              // Keep the current coarse answer until canonical weather arrives;
              // paged feeds still prepare their fresh canonical pages on demand.
              const waitCanonical=weatheredView&&api.canExport&&!api.canExport()&&!api.previewScene().paged;
              if(waitCanonical){
                // The draft reads the lattice's own Time, so it does not wait for the whole map's (which waits for it: previewWorkPending).
                if(previewLattice&&2*detailLevel()>=2&&!draftReady)for(const rect of draft)plan.push({rect,want:2*detailLevel(),block:true});
                wakeLadder(100);
              }
              else{
                if(holding||!finalNow)for(const rect of draft)plan.push({rect,want:2*detailLevel(),block:true});
                if(!holding&&finalNow){for(const rect of walk(planFinals(ground.grid,previewing?HELD_PIXELS:FINAL_PIXELS)))plan.push({rect,want:level,final:true});}
                else wakeLadder(Math.max(16,(released||quiet>=250?DRAFT_WAIT:250)-quiet));
              }
            }
          }else wakeLadder(100-quiet);
        }else{
          if(blocks.size){
            // A completed final hides the coarse image, but its immutable F
            // inputs still answer the next drag. Keep only a covering record
            // at this level and within the existing optional cache quota.
            const count=blocks.size;dropBlocks(e=>!(colorInputCurrent(e)&&e.level===4*detailLevel()&&coversView(e,v)));
            if(blocks.size!==count){paintedView=-1;presentView();}
          }
          // The Time result the next gesture begins with, once the view has been quiet for a quarter second (readyGesture).
          const readyKey=[serial,viewEpoch,rev.B,gpuBudget].join(',');
          if(previewLattice&&levelsOn&&weatheredView&&!previewing&&!navigating()&&!holding&&quiet>=250&&gestureReady!==readyKey){
            const region=gestureWindow(),p=region?previewLattice.plan(region,true,true):null;
            if(p?.tm&&!p.reuse&&gpuResident()+p.additionalBytes<=gpuBudget)plan.push({rect:v,want:4*detailLevel(),ready:region,readyKey});
            else gestureReady=readyKey;
          }
          // The ring around the view is baked after a second without input.
          if(quiet<1000)wakeLadder((quiet<250?250:1000)-quiet);
          else if(!previewing&&!navigating()&&detailLevel()===1){const ring=staleGround(v,around);owners=ring.owners;for(const rect of walk(planFinals(ring.grid,HELD_PIXELS)))plan.push({rect,want:1,final:true});}   // a detail level bakes only what is seen: its ring would evict itself
        }
        // 2c: the bakes that may still stand are checked first. Each one's inputs are fed and its checksum submitted without waiting for the
        // GPU, and one wait answers them all. The rest are planned again without them; a bake whose checksum differs is not checked again for
        // this change (missed), and one the edit itself went through is not checked at all.
        if(!overview&&!previewing&&!holding&&plan.some(j=>j.final)){
          const checks=[],shape=lastInput?.stage==='A'?editRect:null;
          try{
            for(const e of owners.keys()){
              if(suspended||token!==serial||viewToken!==viewEpoch||busy||readWaiting||previewing!==interacting())break;   // a pixel read waits: it goes next (inspectNow)
              if(!e||e.missed===token||!keepable(e,detailLevel(),weatheredView))continue;
              e.missed=token;if(shape&&intersects(e,shape))continue;
              const rect={x:e.x,y:e.y,width:e.width,height:e.height},controller=new AbortController();activeBake={controller,rect};
              try{const got=await bake(rect,false,controller.signal,()=>token!==serial||busy||viewToken!==viewEpoch&&!intersects(rect,state()),detailLevel(),false,false,e,true);if(got)checks.push([e,got.pending]);}
              finally{if(activeBake?.controller===controller)activeBake=null;}
            }
          }finally{
            let any=false;
            for(const [e,pending] of checks){const now=await pending;if(now&&e.count>0&&sources.has(e)){keepSource(e,now);any=true;}}
            if(any){paintedView=-1;presentView();overlays();plan.length=0;rerun=true;}
          }
        }
        // Immutable F inputs survive another F edit. Finish this cheap
        // native sweep without a new rAF wait after every input; a partial
        // cache, geometry/Time edit or navigation still replans immediately.
        const canContinueColor=color=>color&&allColor&&lastInput?.stage==='F'&&[...staleGround(v).owners.keys()].every(e=>e&&colorCurrent(e));
        const colored=new Set();
        for(const [jobIndex,{rect,want,block=false,fineTurn=false,final=false,color=null,ready=null,readyKey=''}] of plan.entries()){
          if(suspended||(token!==serial&&!canContinueColor(color))||viewToken!==viewEpoch||busy||readWaiting||previewing!==interacting()){rerun=true;break;}
          if((previewing||navigating())&&!intersects(rect,v))continue;
          if(block){
            const key=blockKey(rect,want),prior=blocks.get(key);if(blockCurrent(prior))continue;
            // Retained weather can answer a shape edit, but cannot answer a new
            // Rain value. Wait for that request instead of baking it repeatedly.
            if(prior&&!prior.dirty&&!changedSince(prior.serial,prior.input,'F',prior.lattice)&&prior.weatherRevB<rev.B&&!api.canExport?.()){wakeLadder(100);continue;}
            // Finish a small coarse refresh even if newer input arrives. Its
            // source revision stays old; the next turn picks up the newest edit.
            const finishOnInput=Boolean(previewLattice&&want>=4&&want===coarseLevel),controller=new AbortController();activeBake={controller,rect,finishOnInput,preview:want>=4};const raster=previewRaster(want),owner=gesture,startedAt=performance.now();let e;
            try{if(lastInput?.stage==='F'&&colorInputCurrent(prior)){
              const result=await renderer.renderColorTile(prior.color,drawOptions?.()??api.drawOptions?.()??{}),bitmap=new OffscreenCanvas(Math.ceil(rect.width/(prior.pixel??want)),Math.ceil(rect.height/(prior.pixel??want)));bitmap.getContext('2d').drawImage(result.canvas,0,0);e={...prior,bitmap,serial:token,rev:{...rev}};
            }else e=await bake(rect,false,controller.signal,()=>!finishOnInput&&token!==serial||busy||viewToken!==viewEpoch,want,false,true,null,false,raster);}
            finally{if(activeBake?.controller===controller)activeBake=null;}
            if(raster.fastRaster&&owner&&owner.previewQuality==='auto'){
              owner.previewPictures++;const timeRuns=previewLattice?.stats().timeRuns;
              renderer.previousChunk.then(()=>{
                if(gesture!==owner)return;
                const now=performance.now(),last=owner.previewCompletion;
                // Ignore the cold source/Time pass. Waiting for input is not
                // counted (sculpt-preview.js createPreviewLoad complete).
                if(previewLoad.complete(now,startedAt,!last||last.timeRuns!==timeRuns))schedule();
                owner.previewCompletion={at:now,timeRuns};
              },()=>{});
            }
            e.block=true;e.dirty=changedSince(e.serial,e.input,'F',e.lattice);e.bakedAt=performance.now();if(!e.color)await retainColor(e);
            if(want===coarseLevel){fineSinceCoarse=false;}
            if(prior){if(prior.color!==e.color)renderer.releaseColorTile(prior.color);blockBytes-=prior.bytes;}blocks.set(key,e);blockBytes+=e.bytes;
            // A preview shown before its voxel count was checked (VoxelSurface render) and found wrong is drawn again, with its geometry record
            // given up: a color-only redraw (renderColorTile above, which carries late along) would show the same wrong rock.
            const late=e.late;if(late)late.then(wrong=>{const now=blocks.get(key);if(!wrong||now?.late!==late)return;now.late=null;now.dirty=true;if(now.color){renderer.releaseColorTile(now.color);now.color=null;}schedule();},()=>{});
            paintedView=-1;presentView();presented();rerun=true;
            // The gates in this picture have already answered input. Compile
            // their exact final set without holding another preview behind it.
            const state=renderer.specKey();
            if(e.pipelineKey===state.key&&!renderer.specCache.has(state.key)&&!pipelineWaits.has(state.key))watchPipelines(state.key,renderer.specialize(state));
            if(token!==serial||viewToken!==viewEpoch){rerun=true;break;}continue;
          }
          if(ready){
            const controller=new AbortController();activeBake={controller,rect};
            try{await readyGesture(ready,controller.signal,()=>token!==serial||busy||viewToken!==viewEpoch||interacting());gestureReady=readyKey;}
            catch(error){if(error.name==='TerrainMemoryError')gestureReady=readyKey;else if(error.name!=='AbortError')throw error;}
            finally{if(activeBake?.controller===controller)activeBake=null;}
            continue;
          }
          if(color){
            // The bakes that kept their color inputs are redrawn up to four at a time, into the cells they own.
            if(colored.has(color))continue;
            const batch=plan.slice(jobIndex).filter(j=>j.color&&!colored.has(j.color)).slice(0,4).map(j=>j.color),colorSerial=serial,colorRev={...rev},controller=new AbortController();activeBake={controller,rect};
            try{
              const seen=staleGround(v).grid,result=await renderer.renderColorTiles(batch.map(e=>e.color),drawOptions?.()??api.drawOptions?.()??{},{x:seen.x,y:seen.y,width:seen.nx*CELL,height:seen.ny*CELL,scale});
              batch.slice(0,result.regions.length).forEach((e,i)=>{colored.add(e);if(!overview&&e.weathered===weatheredView)recolor(result.canvas,e,result.regions[i],colorSerial,colorRev,result.pipelineKey);});
            }finally{if(activeBake?.controller===controller)activeBake=null;}
            fineSinceCoarse=true;rerun=true;
            showFinals(batch,canContinueColor(color));
            if((token!==serial&&!canContinueColor(color))||viewToken!==viewEpoch){rerun=true;break;}
            continue;
          }
          if(final){
            if(fineTurn)fineSinceCoarse=true;
            if(holding)continue;
            const controller=new AbortController();activeBake={controller,rect};let e;
            // Scrolling changes the plan, but ground still in view remains useful. Keep it running instead of restarting on every input.
            try{e=await bake(rect,false,controller.signal,()=>token!==serial||busy||viewToken!==viewEpoch&&!intersects(rect,state()),want,false,false,null,false,{pixelScale:want,fastRaster:false},false,composeFinal);}
            catch(err){if(want<1&&String(err.message).includes('of GPU memory')){finest=want*2;rerun=true;break;}throw err;}   // fall back to the next coarser level, never the banner
            finally{if(activeBake?.controller===controller)activeBake=null;}
            // Keep the focus source resident while its pipeline finishes.
            // Preparing the rest would evict it before the first final draw.
            if(!e){if(!pipelineWaits.has(renderer.specKey().key))rerun=true;break;}
            rerun=true;if(lastInput?.stage==='F')fineSinceCoarse=true;
            if(e.count){showFinals([e]);await retainColor(e);}
            if(token!==serial||viewToken!==viewEpoch)break;
            continue;
          }
          const key=cacheKey(rect,size);let e=cache.get(key);
          if(e&&!e.dirty){hits++;cache.delete(key);cache.set(key,e);continue;}
          const controller=new AbortController();activeBake={controller,rect};
          try{e=await bake(rect,false,controller.signal,()=>token!==serial||busy||viewToken!==viewEpoch&&!intersects(rect,state()),want,overview);}
          finally{if(activeBake?.controller===controller)activeBake=null;}
          if(!e){if(!pipelineWaits.has(renderer.specKey().key))rerun=true;break;}
          // Keep a completed picture even if a newer input touched it. It remains dirty until the latest revision is baked.
          if(token!==serial){if(!e.fed){e.bitmap.close?.();break;}if(changedSince(e.serial,e.input))e.dirty=true;}
          const prior=cache.get(key);if(prior){prior.bitmap.close?.();cacheBytes-=prior.bytes;cache.delete(key);}
          e.bakedAt=performance.now();cache.set(key,e);cacheBytes+=e.bytes;rerun=true;
          const now=state();
          if(overview&&key===cacheKey(rect,256*displayLevel())&&intersects(rect,now)){
            // A completed tile belongs at the latest camera coordinates, even when input moved the view while it was pending.
            if(paintedView!==viewEpoch||e.dirty){paintedView=-1;presentView();}else{paint(e,now);overlays();}
            presented();
          }
          if(token!==serial||viewToken!==viewEpoch)break;
        }
        // Generated deposits and vents sit where the export puts them and take their colors from the export art under them
        // (sculpt-features.js): one anchor read or one 128 px patch per idle frame, after the view's own images and only once the
        // weather the export reads is in.
        // Not while a material compiles: the fit reads export art, which waits for the compile, and the frame would wait with it (the compile's
        // end redraws, which marks the fits stale again: sculpt.js renderer.onmaterials).
        if(!suspended&&!rerun&&!readWaiting&&token===serial&&viewToken===viewEpoch&&!previewing&&!navigating()&&!holding&&quiet>=1000&&(!api.canExport||api.canExport())&&!renderer.materialsCompiling()&&await features?.fitGround?.(state()))rerun=true;
      }
      if(!rerun&&!interacting()&&!foregroundPending()&&(!api.canExport||api.canExport()))api.renderProgress?.(null);
      const m=metrics();$('timing').textContent=`Render ${Math.round(performance.now()-renderStart)} ms · ${(m.gpuBytes/MB).toFixed(0)} MiB`;$('timing').title='Wall time for the latest viewport render, including any chunk bakes. '+bakes+' bakes · '+evictions+' cache evictions';
    }catch(err){if(err.name==='PipelinesPending'){
      rerun=true;   // keep previews and canonical page preparation moving during compilation
      watchPipelines(err.key,err.ready);
    }else if(recoverAllocation(err))rerun=true;else if(err.name==='AbortError'||err.name==='PreviewReplan')rerun=true;else{console.error(err);$('error').hidden=false;$('error').textContent=err.message;}}
    finally{if(rendering){drawing=false;if(rerun){rerun=false;schedule();}}}
  }
  function recoverAllocation(error){
    if(!(error instanceof TerrainMemoryError)||!terrainBudget.lower('a GPU allocation failure'))return false;
    renderer.evict();for(const e of sources)e.color=null;dropBlocks();previewLattice?.clear();for(const [key,e]of cache)if(!intersects(e,state()))remove(key);
    gpuBudget=terrainBudget.mb*MB;find('[data-gpu]').value=terrainBudget.mb;
    api.fitGpuBudget?.();configureChunks();paintedView=-1;schedule();return true;
  }
  async function recoverMemory(error){
    if(!(error instanceof TerrainMemoryError))return false;
    // Time can fail alongside a useful view bake. Let that submitted work
    // finish before releasing its working textures or changing its budget.
    cancelBake();viewEpoch++;
    while(renderer.busy||drawing)await tick();
    return recoverAllocation(error);
  }
  // H7b: during a gesture a change is answered at once, not at the next animation frame (a pointer move is already one event a frame): the bake of
  // the change's chunks starts as soon as the one in flight ends, and nothing waits for a frame between them.
  let pendingFrame=null,readWaiting=0;   // readWaiting: pixel reads waiting for the renderer (holdForRead)
  const MICRO_CHAIN_MAX=8,chainBreak=new MessageChannel();let microChain=0;chainBreak.port1.onmessage=()=>{microChain=0;};
  function setSuspended(on) {
    if(suspended===on)return;suspended=on;
    if(on){cancelBake();viewEpoch++;clearTimeout(ladderTimer);ladderTimer=null;if(pendingFrame!==null)cancelAnimationFrame(pendingFrame);pendingFrame=null;pending=false;rerun=false;}
    else schedule();
  }
  function schedule() {
    if(suspended)return;
    // Input may have queued a presentation while the last bake was pending.
    // Once it ends, start the latest interactive refresh immediately as well.
    // Not while a pixel read waits: a frame steps aside for it (readWaiting), and the read waits for an animation frame to take the
    // renderer. Frames chained by microtasks never let one through, so a read during a World slider drag (Pick's card) hung the page.
    // Nor more than a few frames in a row without the page getting a task in between: a frame that asks to run again without awaiting
    // anything that resolves on a task (drawing at Fit with a tool that brings a new rock type did) would otherwise chain microtasks
    // forever, and nothing else (input, timers, a pipeline compile) would ever run. Past the cap the next frame waits for an
    // animation frame; the message posted with the first frame of a chain resets the count as soon as any task runs.
    const immediate=levels&&interacting()&&!drawing&&!readWaiting&&microChain<MICRO_CHAIN_MAX;
    if(pending&&(!immediate||pendingFrame===null))return;
    if(pendingFrame!==null){cancelAnimationFrame(pendingFrame);pendingFrame=null;}
    pending=true;
    if(immediate){if(microChain++===0)chainBreak.port2.postMessage(0);queueMicrotask(frame);}
    else pendingFrame=requestAnimationFrame(()=>{pendingFrame=null;frame();});
  }
  function resize() {
    if(busy){resizePending=true;return;}resizePending=false;
    cancelBake();
    const centre=state();centre.x+=centre.width/2;centre.y+=centre.height/2;
    if (overview) scale=Math.min((viewport.clientWidth-28)/map.width,(viewport.clientHeight-28)/map.height);
    stage.style.width=map.width*scale+'px'; stage.style.height=map.height*scale+'px'; stage.style.margin=overview?'auto':'0'; stage.style.overflow='visible';
    const width=Math.max(1,Math.min(viewport.clientWidth,Math.ceil(map.width*scale))),height=Math.max(1,Math.min(viewport.clientHeight,Math.ceil(map.height*scale)));
    for (const c of [canvas,overlay]) { c.width=width; c.height=height; c.style.width=width+'px'; c.style.height=height+'px'; c.style.inset='auto'; }
    if(!overview){viewport.scrollLeft=centre.x*scale-canvas.width/2;viewport.scrollTop=centre.y*scale-canvas.height/2;}
    position();viewEpoch++;if(renderer&&!renderer.busy)configureChunks();schedule();
  }
  function position() { const [sx,sy]=readScroll(); for (const c of [canvas,overlay]) { c.style.left=sx+'px'; c.style.top=sy+'px'; }api.setViewFocus?.(state()); }
  function navigationChanged() {
    readScroll();
    if(activeBake&&!intersects(activeBake.rect,state()))cancelBake();
    position();viewEpoch++;lastScroll=performance.now();lastInputAt=performance.now();released=false;schedule();
    clearTimeout(navigationTimer);
    navigationTimer=setTimeout(()=>{navigationTimer=null;schedule();},navigationDelay);
  }
  // zoom(next, at): to a scale or 'overview', keeping the view's center, or centering on `at` ({x, y} in art pixels) when given.
  function zoom(next,at=null) {
    $('fit').setAttribute('aria-pressed',String(next==='overview'));$('one').setAttribute('aria-pressed',String(next===1));$('zoom').value=String(next);
    const v=state(),cx=at?.x??v.x+v.width/2,cy=at?.y??v.y+v.height/2;overview=next==='overview';if(!overview)scale=clamp(Number(next)||1,.1,4);
    resize();viewport.scrollLeft=Math.max(0,cx*scale-canvas.width/2);viewport.scrollTop=Math.max(0,cy*scale-canvas.height/2);position();schedule();
  }
  $('fit').onclick=()=>zoom('overview');$('one').onclick=()=>zoom(1);$('zoom').onchange=e=>zoom(e.target.value==='overview'?'overview':Number(e.target.value));
  // Pinch (Ctrl or Cmd with the wheel, which is how Chrome sends a trackpad pinch; Safari's gesture events) steps through the zoom
  // menu's levels and keeps the point under the pointer where it is. A plain wheel or two-finger scroll still pans. On a touch screen
  // two fingers pan and pinch (touchNavigation below); iPad Safari sends gesture events for that pinch too, which wait while a finger is down.
  const ZOOM_LEVELS=[.25,.5,1,2,4];
  function zoomStep(dir,event){
    if(busy||gesture)return;
    const at=screen(event),next=dir>0?(overview?ZOOM_LEVELS.find(v=>v>scale+.001)??ZOOM_LEVELS[0]:ZOOM_LEVELS.find(v=>v>scale+.001)):(overview?null:ZOOM_LEVELS.slice().reverse().find(v=>v<scale-.001)??'overview');
    if(next==null||next===scale&&!overview)return;
    zoom(next);if(next==='overview')return;
    const r=overlay.getBoundingClientRect();viewport.scrollLeft=Math.max(0,at.x*scale-(event.clientX-r.left));viewport.scrollTop=Math.max(0,at.z*scale-(event.clientY-r.top));position();schedule();
  }
  let pinch=0,pinchAt=0;
  viewport.addEventListener('wheel',event=>{
    if(!event.ctrlKey&&!event.metaKey)return;
    event.preventDefault();const now=performance.now();if(now-pinchAt>300)pinch=0;pinchAt=now;
    pinch-=event.deltaMode===1?event.deltaY*16:event.deltaY;
    if(Math.abs(pinch)>=40){zoomStep(Math.sign(pinch),event);pinch=0;pinchAt=now+180;}   // one level a step; a short pause before the next
  },{passive:false});
  let gestureScale=1;
  viewport.addEventListener('gesturestart',event=>{event.preventDefault();gestureScale=1;});
  viewport.addEventListener('gesturechange',event=>{event.preventDefault();if(touches.size)return;const ratio=event.scale/gestureScale;if(ratio>1.25||ratio<.8){zoomStep(ratio>1?1:-1,event);gestureScale=event.scale;}});
  $('tile-grid').onchange=()=>schedule();
  $('weathered-view').onchange=()=>{
    weatheredView=$('weathered-view').checked;
    try{localStorage.setItem('terraform-weathered-view',String(weatheredView));}catch{}
    cancelBake();viewEpoch++;schedule();
  };
  viewport.addEventListener('scroll',navigationChanged,{passive:true}); new ResizeObserver(resize).observe(viewport);
  function screen(event) { const r=overlay.getBoundingClientRect(),v=state(); return {x:v.x+(event.clientX-r.left)/scale,z:v.y+(event.clientY-r.top)/scale}; }
  function pick(cx,cy) {
    const v=state(),x=clamp(v.x+cx/scale,0,map.width-1),sy=v.y+cy/scale;
    let previousY=sy+170,previous=previousY-(Math.max(config.seaLevel,visibleSample(x,previousY))-config.baseHeight)/2-sy;
    for (let y=previousY-2;y>=sy-80;y-=2) { const value=y-(Math.max(config.seaLevel,visibleSample(x,y))-config.baseHeight)/2-sy; if (value<=0 && previous>=0) return [x,clamp(previousY-2*previous/Math.max(1e-6,previous-value),0,map.height-1)]; previous=value; previousY=y; }
    return [x,clamp(sy,0,map.height-1)];
  }
  function pickWorld(p) { const v=state(); return pick((p.x-v.x)*scale,(p.z-v.y)*scale); }
  let navigationPointer=null;
  function navigate(event){const r=navigatorCanvas.getBoundingClientRect();if(overview)zoom(1);viewport.scrollLeft=clamp((event.clientX-r.left)/r.width,0,1)*map.width*scale-canvas.width/2;viewport.scrollTop=clamp((event.clientY-r.top)/r.height,0,1)*map.height*scale-canvas.height/2;navigationChanged();}
  navigatorCanvas.onpointerdown=event=>{if(event.button!==0||busy||gesture||features?.busy)return;event.preventDefault();navigationPointer=event.pointerId;navigatorCanvas.setPointerCapture(event.pointerId);navigate(event);};
  navigatorCanvas.onpointermove=event=>{if(navigationPointer===event.pointerId)navigate(event);};
  const endNavigation=event=>{if(navigationPointer!==event.pointerId)return;navigationPointer=null;if(navigatorCanvas.hasPointerCapture(event.pointerId))navigatorCanvas.releasePointerCapture(event.pointerId);navigationChanged();};
  for(const name of ['pointerup','pointercancel','lostpointercapture'])navigatorCanvas.addEventListener(name,endNavigation);
  navigatorCanvas.onkeydown=event=>{const d={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];if(!d||busy||gesture||features?.busy)return;event.preventDefault();event.stopPropagation();if(overview)zoom(1);viewport.scrollLeft+=d[0]*canvas.width*.2;viewport.scrollTop+=d[1]*canvas.height*.2;navigationChanged();};
  // Pick and the Surface section's inspector: what the draw laid at one art pixel ({x, y}: screen(event)), from a small final-scale draw around
  // it that records that pixel (renderer.setProbe); null when the pixel is off the map, {unread: true} when the draw recorded nothing there.
  // One read at a time: they share the probe and the chunk renderer, so a second click's read waits for the first's.
  // A read goes between the canvas's own draws, not after the whole view is final: it waits for the draw in flight (a frame lets it in at its
  // next tile: readWaiting) and for queued World inputs, then holds the renderer as a frame does (drawing), so no frame, ring bake or final
  // starts under it; the frame it held off runs after it. A read that still meets the renderer busy (work outside the frames) tries once more
  // after that work ends; one that needs pipelines still compiling lets the frames run while it waits for them.
  const offMap=at=>{const x=Math.floor(at.x),y=Math.floor(at.y);return x<0||y<0||x>=Math.floor(map.width)||y>=Math.floor(map.height);};
  let inspecting=Promise.resolve();
  // `current`: whether the asker still wants this read; one superseded while queued (another pick, an undo's refresh, the card closed) is
  // dropped before it takes the renderer, so a run of reads cannot hold the map's frames off.
  function inspect(at,current=()=>true){const run=inspecting.then(()=>current()?inspectNow(at):{superseded:true});inspecting=run.catch(()=>{});return run;}
  // own: the canvas's own work outside the frames (an export's tiles and art, debugBake), which holds the renderer between frames as a read
  // does but neither waits for an export (it may be one: busy) nor for queued inputs (it waited for them in idle()). A read also waits
  // while an export runs, so it cannot land between the export's tiles.
  async function holdForRead(own=false){readWaiting++;try{while(drawing||renderer.busy||!own&&(busy||api.pendingInputs?.()))await tick();}finally{readWaiting--;}drawing=true;}
  // While the editor is busy (an export) a frame between its tiles has nothing to do: setBusy(false) schedules the next one.
  async function heldBake(...args){await holdForRead(true);try{return await bake(...args);}finally{drawing=false;if(!busy)schedule();}}
  function releaseRead(){drawing=false;schedule();}
  async function inspectNow(at){
    if(offMap(at))return null;
    const x=Math.floor(at.x),y=Math.floor(at.y),W=Math.floor(map.width),H=Math.floor(map.height),size=Math.min(32,W,H),rect={x:clamp(x-16,0,W-size),y:clamp(y-16,0,H-size),width:size,height:size};
    let retried=false,compiles=0;
    for(;;){
      await holdForRead();
      let held=true;   // while a retry awaits, a frame can take drawing: release only this attempt's hold
      const release=()=>{if(!held)return;held=false;renderer.setProbe(null);releaseRead();};
      try{renderer.setProbe({x,y});const e=await bake(rect,false,undefined,null,1,false,false,null,false,{pixelScale:1,fastRaster:false},true);e?.bitmap?.close?.();return await renderer.readProbe()??{unread:true};}
      catch(error){
        if(error.name==='PipelinesPending'&&compiles++<3){release();await error.ready;continue;}
        if(/already rendering/.test(error.message)&&!retried){retried=true;release();while(renderer.busy)await tick();continue;}
        throw error;
      }
      finally{release();}
    }
  }
  // Where an art pixel's center is on the page now (Pick's card follows it as the view moves).
  function client(at){const r=overlay.getBoundingClientRect(),v=state();return {x:r.left+(Math.floor(at.x)+.5-v.x)*scale,y:r.top+(Math.floor(at.y)+.5-v.y)*scale};}
  function localPoint(event){const p=screen(event),q=pickWorld(p);return {x:q[0],y:q[1]};}
  function nodeMetadata(index){return api.selectionNode?api.selectionNode(index):api.nodeMetadata?api.nodeMetadata(index):api.graph()[index];}
  const groundAt=(x,y)=>Math.max(config.seaLevel,visibleSample(x,y));
  const project=p=>({x:p.x,y:p.y-(groundAt(p.x,p.y)-config.baseHeight)/2});
  // A shape's points are drawn at the ground's height under them. While shapes are moved, turned or scaled or a point is dragged, and after,
  // until the fields hold the heights of their new place (api.heightKnown: the CPU copy waits for the release, then the Time pass's), each point
  // keeps the height it had when the gesture began, and the pivot its own. The path stays under the pointer and does not jump as the old ground
  // at the new place, then the new heights, arrive (a landform's path brings its height with it). Per shape index: {heights, pivot, crest}.
  // The editor's own edits (the transform bar, arrow nudges, PageUp / PageDown, the card) hold the same way (holdShapes, before they edit).
  // A height edit moves the held heights with it: a landform's path stands (crest - plain) * along over the plain, so a held height's rise scales
  // as its crest's does (with Height reference Ground the elevation is an offset, so it adds); another kind's held heights stay as they were.
  const heldShapes=new Map();
  const crestOf=n=>n?.kind==='landform'&&Number.isFinite(n.params?.elevation)?{ground:landformGround(n.params),e:landformElevation(n.params,config.seaLevel)}:null;
  function holdShapes(indices){
    for(const i of indices){
      const n=nodeMetadata(i);if(!n?.points?.length)continue;
      if(heldShapes.get(i)?.heights.length===n.points.length)continue;   // an edit before this one has not landed: its heights stay
      const c=selectionTransform(n).values;heldShapes.set(i,{heights:n.points.map(p=>groundAt(p.x,p.y)),pivot:groundAt(c.x,c.y),crest:crestOf(n)});
    }
  }
  function heldHeight(held,n){
    const was=held.crest,now=crestOf(n),b=config.baseHeight;
    if(!was||!now||was.ground!==now.ground||was.e===now.e)return h=>h;
    const sea=h=>Math.max(config.seaLevel,h);   // the view draws water at the sea's surface (groundAt)
    if(now.ground)return h=>sea(h+now.e-was.e);
    return Math.abs(was.e-b)<1e-6?h=>h:h=>sea(b+(h-b)*(now.e-b)/(was.e-b));
  }
  const known=(x,y)=>api.heightKnown?.(x,y,weatheredView)??true;   // as the view reads them (visibleSample)
  const settled=n=>{const c=selectionTransform(n).values;return known(c.x,c.y)&&n.points.every(p=>known(p.x,p.y));};
  function geometry(index){
    const n=nodeMetadata(index);let held=heldShapes.get(index);
    if(held&&(held.heights.length!==n?.points?.length||!gesture&&settled(n))){heldShapes.delete(index);held=null;}
    // selectionGeometry projects the points in order (map's index), then the pivot (no index).
    const lift=held&&heldHeight(held,n);
    return selectionGeometry(n,held?(p,i)=>({x:p.x,y:p.y-(lift(Number.isInteger(i)?held.heights[i]:held.pivot)-config.baseHeight)/2}):project,state());
  }
  function refreshHover(event){
    if(gesture||pan||busy||features?.active||api.picking?.()||api.currentTool()!=='move'||api.drawMode?.()==='add'||api.pathAdding?.()){hoveredNode=-1;overlay.style.cursor=pan?'grabbing':'crosshair';return;}
    const q=screen(event),hit=hitSelection(geometry(api.selection()),{x:q.x,y:q.z},api.pathEditing?.());
    const feature=!hit&&!api.pathEditing?.()&&features?.hitAt?.(q);
    hoveredNode=feature?-1:api.pickAt(localPoint(event));
    if(feature){overlay.style.cursor='move';return;}
    overlay.style.cursor=hit?.action==='rotate'?'grab':hit?.action==='scale'?'nwse-resize':hit?.action==='point'?'crosshair':hoveredNode>=0||hit?'move':'default';
  }
  overlay.addEventListener('pointerdown',event=>{
    if(![0,1].includes(event.button)||busy||gesture||pan||api.gestureActive?.()||!api.ready())return;event.preventDefault();overlay.focus({preventScroll:true});overlay.setPointerCapture(event.pointerId);
    if(space||event.button===1){pan={id:event.pointerId,x:event.clientX,y:event.clientY,left:viewport.scrollLeft,top:viewport.scrollTop};return;}
    // Pick (sculpt.js pickHere): with the Pick tool, or Alt held whatever the tool, the click reads its pixel and does nothing else (the
    // features' own handler, which listens first, leaves an Alt-click to this one).
    if(api.pickHere?.(event,(q=>({x:q.x,y:q.z}))(screen(event)),localPoint(event))){event.stopImmediatePropagation();return;}
    if(features?.active)return;
    const p=localPoint(event),start=performance.now();hover=[p.x,p.y];
    // Select (V) picks a generated feature before a shape, unless a selected shape's handle is under the pointer (sculpt-features.js).
    if(api.currentTool()==='move'&&api.drawMode?.()!=='add'&&!api.pathEditing?.()&&!api.pathAdding?.()){const q=screen(event);if(!hitSelection(geometry(api.selection()),{x:q.x,y:q.z})&&features?.pointerSelect(event,q)){schedule();return;}}
    if(api.pathAdding?.()){api.addPathPoint(p);schedule();return;}
    if(api.currentTool()==='move'&&api.drawMode?.()!=='add'){
      const screenPoint=screen(event),selected=api.selection(),handles=geometry(selected);
      const hit=hitSelection(handles,{x:screenPoint.x,y:screenPoint.z},api.pathEditing?.());
      // Shift-click adds a shape to the selection or removes it (the sole selected shape keeps Shift + drag for height); pressing any
      // selected shape drags them all (sculpt.js beginRegionalMove).
      const members=api.selectedShapes?.()||[],picked=hit?selected:api.pickAt(p);
      const toggle=!hit&&event.shiftKey&&!api.pathEditing?.()&&api.toggleShape&&picked>=0&&!(members.length===1&&members[0]===picked);
      if(!hit&&event.shiftKey&&picked<0&&!api.pathEditing?.()&&members.length)return;   // a Shift-click that misses keeps the selection, as features do
      if(toggle&&!api.toggleShape(picked)){schedule();return;}
      const index=hit||toggle||members.length>1&&members.includes(picked)?picked:api.selectAt(p);if(index<0)return;
      const group=(api.selectedShapes?.()||[]).length>1;
      const pointIndex=hit?.action==='point'?hit.index:-1;api.selectPathPoint?.(pointIndex);
      // In path mode empty ground selects; only a point can start a drag.
      if(api.pathEditing?.()&&pointIndex<0)return;
      // Shift + drag sets the shape's height setting (sculpt.js heightControl: a landform's Elevation); a shape without one (Reset ground) starts no drag.
      const action=hit?.action==='rotate'||hit?.action==='scale'||pointIndex>=0?hit.action:event.shiftKey&&!group&&!nodeMetadata(index)?.joined?'height':'move',height=action==='height'?api.heightOf?.(index)??null:null;
      if(action==='height'&&height===null)return;
      holdShapes(group?api.selectedShapes():[index]);
      const h=geometry(index);if(api.beginMove(index)===false)return;
      gesture={id:event.pointerId,clientX:event.clientX,clientY:event.clientY,type:'move',index,start,p,screen:screenPoint,handles:h,height,pointIndex,point:pointIndex>=0?{...nodeMetadata(index).points[pointIndex]}:null,action};
    }else{
      const q=screen(event),hit=api.drawMode?.()==='add'?hitSelection(geometry(api.selection()),{x:q.x,y:q.z},true):null;
      const anchor=hit?.action==='point'?hit.index:-1,startPoint=anchor>=0?nodeMetadata(api.selection()).points[anchor]:p;
      api.beginStroke(api.drawingKind?.()||api.currentTool(),startPoint,api.strokeOptions(),anchor);
      gesture={id:event.pointerId,clientX:event.clientX,clientY:event.clientY,type:'stroke',points:[startPoint],start};
    }
    pendingStrokeTime=start;metadata?.update?.();schedule();
  });
  function preview(event,final=false){
    // A held transform uses projected coordinates directly. Picking terrain
    // again costs many authored-height samples and does not enter its edit.
    if(gesture?.id===event.pointerId&&gesture.clientX===event.clientX&&gesture.clientY===event.clientY)return;
    if(api.currentTool()!=='move'||api.drawMode?.()==='add')hover=pickWorld(screen(event));
    if(gesture?.id!==event.pointerId)return;
    if(gesture.type==='stroke'&&Math.hypot(hover[0]-gesture.points.at(-1).x,hover[1]-gesture.points.at(-1).y)>(final?0:3)){gesture.clientX=event.clientX;gesture.clientY=event.clientY;gesture.points.push({x:hover[0],y:hover[1]});pendingStrokeTime=performance.now();api.previewStroke(gesture.points);}
    else if(gesture.type==='move'){
      gesture.clientX=event.clientX;gesture.clientY=event.clientY;const q=screen(event),h=gesture.handles,c=h.pivot,around=(a,b,c1,d)=>[a,b,c1,d,c.x-a*c.x-c1*c.y,c.y-b*c.x-d*c.y];let edit;
      if(gesture.action==='point'){let dx=q.x-gesture.screen.x,dy=q.z-gesture.screen.z;if(event.shiftKey){if(Math.abs(dx)>Math.abs(dy))dy=0;else dx=0;}edit={point:{index:gesture.pointIndex,x:gesture.point.x+dx,y:gesture.point.y+dy}};}
      else if(gesture.action==='rotate'){let angle=Math.atan2(q.z-h.centre.y,q.x-h.centre.x)-Math.atan2(gesture.screen.z-h.centre.y,gesture.screen.x-h.centre.x);if(event.shiftKey)angle=Math.round(angle/(Math.PI/12))*Math.PI/12;edit={matrix:around(Math.cos(angle),Math.sin(angle),-Math.sin(angle),Math.cos(angle))};}
      else if(gesture.action==='scale'){let k=clamp(Math.hypot(q.x-h.centre.x,q.z-h.centre.y)/Math.max(1,Math.hypot(gesture.screen.x-h.centre.x,gesture.screen.z-h.centre.y)),.2,4);if(event.shiftKey)k=Math.round(k*10)/10;edit={matrix:around(k,0,0,k)};}
      else if(gesture.action==='height')edit={height:gesture.height+(gesture.screen.z-q.z)*1.5};
      else edit={dx:q.x-gesture.screen.x,dy:q.z-gesture.screen.z};pendingStrokeTime=performance.now();api.previewMove(edit);
    }
  }
  overlay.addEventListener('pointermove',event=>{const q=screen(event);focus=[q.x,q.z];
    if(pan?.id===event.pointerId){viewport.scrollLeft=pan.left-event.clientX+pan.x;viewport.scrollTop=pan.top-event.clientY+pan.y;navigationChanged();return;}
    if(navigating()&&!gesture)return;
    preview(event);refreshHover(event);if(passability?.active){const p=pickWorld(screen(event));passability.inspect(...p);}if(gesture?.id===event.pointerId)schedule();requestOverlay();
  });
  overlay.addEventListener('pointerleave',()=>{hoveredNode=-1;hover=null;overlays();});
  const end=event=>{if(pan?.id===event.pointerId){pan=null;navigationChanged();}if(gesture?.id===event.pointerId){const commit=event.type==='pointerup';released=commit;if(commit)preview(event,true);const s=gesture;gesture=null;if(s.type==='move')api.endMove(commit);else api.endStroke(commit);released=commit;if(commit)pendingStrokeTime=performance.now();}if(overlay.hasPointerCapture(event.pointerId))overlay.releasePointerCapture(event.pointerId);schedule();};
  for(const name of ['pointerup','pointercancel','lostpointercapture'])overlay.addEventListener(name,end);
  // Touch: one finger uses the tool, two fingers pan and pinch the map. A finger's press waits until it moves 8 px or lifts before the
  // tools see it, so a second finger that lands before then pans without the first having placed a feature, picked a pixel, selected a
  // shape or begun a stroke; one that lands later cancels what the first began, as Escape does. Two fingers do not pan under a Pencil or
  // mouse gesture. Pinching steps through the zoom
  // menu's levels (one a doubling of the fingers' spread) and the art point between the fingers stays between them. A finger left down
  // after a pan does nothing until every finger is up or a second joins it again. Apple Pencil and the mouse are not touches and are not held back.
  const TOUCH_SLOP=8,replayed=new WeakSet();
  let touchWait=null;   // the first finger's held press: {event}
  const forward=(type,from,extra={})=>{
    const e=new PointerEvent(type,{bubbles:true,cancelable:true,composed:true,pointerId:from.pointerId,pointerType:from.pointerType,isPrimary:from.isPrimary,
      clientX:from.clientX,clientY:from.clientY,screenX:from.screenX,screenY:from.screenY,button:from.button,buttons:from.buttons,width:from.width,height:from.height,
      pressure:from.pressure,shiftKey:from.shiftKey,altKey:from.altKey,ctrlKey:from.ctrlKey,metaKey:from.metaKey,...extra});
    replayed.add(e);overlay.dispatchEvent(e);
  };
  const releaseWait=()=>{if(!touchWait)return;const {event}=touchWait;touchWait=null;const t=touches.get(event.pointerId);if(t)t.forwarded=true;forward('pointerdown',event);};
  const midpoint=()=>{const [a,b]=[...touches.values()];return {clientX:(a.x+b.x)/2,clientY:(a.y+b.y)/2};};
  const spread=()=>{const [a,b]=[...touches.values()];return Math.max(1,Math.hypot(a.x-b.x,a.y-b.y));};
  function beginTouchNavigation(){
    touchWait=null;
    // What the first finger began ends unmade: the terrain's stroke or move, or a feature tool's drag (each listens for its pointer's cancel).
    for(const [id,t] of touches)if(t.forwarded)forward('pointercancel',{pointerId:id,pointerType:'touch',isPrimary:false,clientX:0,clientY:0,screenX:0,screenY:0,button:0,buttons:0,width:1,height:1,pressure:0});
    if(gesture||pan||features?.busy){for(const t of touches.values())t.spent=true;return;}   // a Pencil or mouse gesture holds the map
    const mid=midpoint();
    touchNav={ids:new Set(touches.keys()),anchor:screen(mid),spread:spread()};
    for(const id of touchNav.ids)if(!overlay.hasPointerCapture(id))try{overlay.setPointerCapture(id);}catch{}
    hoveredNode=-1;hover=null;navigationChanged();
  }
  function moveTouchNavigation(){
    // A level each time the spread passes 1.5x (or 1/1.5x) of where the last level began: a doubling of the spread is about one level, and
    // a finger's wobble at the threshold does not step back and forth. At the end of the menu the threshold moves with the fingers.
    const mid=midpoint();
    for(let n=0;n<5&&!busy;n++){
      const ratio=Math.log2(spread()/touchNav.spread),dir=ratio>.6?1:ratio<-.6?-1:0;if(!dir)break;
      const was=overview?'overview':scale;zoomStep(dir,mid);touchNav.spread*=2**dir;if((overview?'overview':scale)===was)break;
    }
    if(!overview){const r=overlay.getBoundingClientRect();viewport.scrollLeft=Math.max(0,touchNav.anchor.x*scale-(mid.clientX-r.left));viewport.scrollTop=Math.max(0,touchNav.anchor.z*scale-(mid.clientY-r.top));}
    navigationChanged();
  }
  const isTouch=event=>event.pointerType==='touch'&&!replayed.has(event);
  viewport.addEventListener('pointerdown',event=>{
    if(!isTouch(event)||event.target!==overlay)return;
    touches.set(event.pointerId,{x:event.clientX,y:event.clientY,spent:Boolean(touchNav)||touches.size>=2});
    event.preventDefault();
    if(touches.size===1){event.stopImmediatePropagation();touchWait={event};return;}
    event.stopImmediatePropagation();
    if(touches.size===2&&!touchNav)beginTouchNavigation();   // also a finger put back beside one left down after a pan
  },{capture:true});
  viewport.addEventListener('pointermove',event=>{
    const t=isTouch(event)&&touches.get(event.pointerId);if(!t)return;
    t.x=event.clientX;t.y=event.clientY;
    if(touchWait?.event.pointerId===event.pointerId){
      if(Math.hypot(event.clientX-touchWait.event.clientX,event.clientY-touchWait.event.clientY)<TOUCH_SLOP){event.stopImmediatePropagation();return;}
      releaseWait();return;   // the tool sees the press, then this move
    }
    if(touchNav?.ids.has(event.pointerId)){event.stopImmediatePropagation();event.preventDefault();moveTouchNavigation();return;}
    if(t.spent||touches.size>1)event.stopImmediatePropagation();
  },{capture:true});
  for(const name of ['pointerup','pointercancel'])viewport.addEventListener(name,event=>{
    const t=isTouch(event)&&touches.get(event.pointerId);if(!t)return;
    touches.delete(event.pointerId);
    if(touchWait?.event.pointerId===event.pointerId){if(name==='pointerup')releaseWait();else{touchWait=null;event.stopImmediatePropagation();}return;}   // a tap: the press, then this lift
    if(touchNav?.ids.has(event.pointerId)){event.stopImmediatePropagation();for(const [,o] of touches)o.spent=true;if(overlay.hasPointerCapture(event.pointerId))overlay.releasePointerCapture(event.pointerId);touchNav=null;navigationChanged();return;}
    if(t.spent)event.stopImmediatePropagation();
  },{capture:true});
  // Space held pans the map, wherever the focus is, but in a text field, in a modal dialog, or on a control the artist reached with Tab,
  // which Space presses. A button the mouse clicked keeps the focus, and Space still pans there (it would press it again).
  let tabbed=false;document.addEventListener('pointerdown',()=>{tabbed=false;},true);document.addEventListener('keydown',event=>{if(event.key==='Tab')tabbed=true;},true);
  const pressesControl=t=>tabbed&&t instanceof Element&&t.matches('button,summary,a[href],[role=button],[role=tab],[role=checkbox],[role=switch],[role=menuitem],[role=option]');
  document.addEventListener('keydown',event=>{if(event.code==='Space'&&!['INPUT','TEXTAREA','SELECT'].includes(event.target.tagName)&&!event.target.closest?.('dialog:modal')&&!pressesControl(event.target)){space=true;event.preventDefault();}if(event.key==='Escape'&&gesture){event.preventDefault();end({pointerId:gesture.id,type:'pointercancel'});}});document.addEventListener('keyup',event=>{if(event.code==='Space')space=false;});
  window.addEventListener('blur',()=>{space=false;pan=null;navigationPointer=null;if(gesture)end({pointerId:gesture.id,type:'pointercancel'});schedule();});
  function budgets(event){if(event?.target===find('[data-gpu]')){terrainBudget.choose(clamp(Number(find('[data-gpu]').value)||terrainBudget.mb,128,TERRAIN_BUDGET_MAX));/* remembered with the budget (sculpt-memory.js), not in the address */}gpuBudget=terrainBudget.mb*MB;heapBudget=clamp(Number(find('[data-heap]').value)||1024,128,8192)*MB;renderer.trimColorTiles(()=>renderer.colorBytes<=colorReserve());api.setBudget?.(heapBudget*.65);api.fitGpuBudget?.();configureChunks();metrics();schedule();}
  find('[data-gpu]').onchange=budgets;find('[data-heap]').onchange=budgets;
  async function idle(){do{while(overlayFrame!==null||drawing||pending||renderer.busy||pipelineWaits.size||navigationTimer||navigating()||api.pendingInputs?.()||ladderTimer&&foregroundPending())await tick();await renderer.previousChunk;}while(overlayFrame!==null||drawing||pending||renderer.busy||pipelineWaits.size||navigationTimer||navigating()||api.pendingInputs?.()||ladderTimer&&foregroundPending());}
  // Each corner is sampled from an awaited canonical weather field (sculpt-map.js cellHeights). No uncached preview height may enter the TNT
  // while lazy tiles are refining.
  async function sampleHeights(signal){
    await idle();
    return cellHeights(map,async req=>{const r=await((api.readHeights??api.read)(req));checkHeap(r);return r;},{signal,step:async()=>{metrics();await tick();}});
  }
  async function* sampleHeightTiles(signal){
    let v=state();
    const priority=t=>{const r={x:t.x*16,y:t.z*16,width:t.width*16,height:t.height*16};return(intersects(r,v)?0:map.width+map.height)+Math.hypot(r.x+r.width/2-v.x-v.width/2,r.y+r.height/2-v.y-v.height/2);};
    // Regional reads await only their own canonical pages. Do not wait for
    // canvas.idle(): useful access colors can precede the remaining art bakes.
    for await(const tile of cellHeightTiles(map,async req=>{const r=await((api.readHeights??api.read)(req));checkHeap(r);return r;},{signal,priority})){
      yield tile;metrics();await tick();v=state();
    }
  }
  // paint(context, rect) draws on each chunk of export art before it is encoded: the map's painted deposits and vents.
  async function exportChunks(accept,signal,paint=null){
    await idle();const size=chunkSize(),total=Math.ceil(map.width/size)*Math.ceil(map.height/size);let index=0;
    for(let y=0;y<map.height;y+=size)for(let x=0;x<map.width;x+=size){signal?.throwIfAborted();const rect={x,y,width:Math.min(size,map.width-x),height:Math.min(size,map.height-y)},entry=await heldBake(rect,true,signal),tile=new OffscreenCanvas(rect.width,rect.height),c=tile.getContext('2d');c.drawImage(entry.bitmap,0,0);entry.bitmap.close?.();paint?.(c,rect);const png=await tile.convertToBlob({type:'image/png'});await accept({...rect,png},index++,total);tile.width=tile.height=1;metrics();}
  }
  // H6b: display invalidations arrive when fields change. Preview lattices can answer immediately; canonical feeds prepare their own current buffers. The overview and save wait for the CPU copy.
  const invalidate=change=>changed({stage:'A',rect:api.expandDirty?.(change?.rect??null)??change?.rect??null,world:false,channels:[{name:'shape',stage:'A'}]});
  api.subscribeSubmit?.(change=>{if(api.gpuFeedActive?.()){pendingStrokeTime ||= performance.now();invalidate(change);}});
  api.subscribe?.(change=>{pendingStrokeTime ||= performance.now();markCoarse(change?.rect??null);if(!api.gpuFeedActive?.())invalidate(change);});
  function setBusy(on){busy=on;api.setBusy(on);$('weathered-view').disabled=on;find('[data-gpu]').disabled=on;find('[data-heap]').disabled=on;if(!on){if(resizePending)resize();else schedule();}}
  // The export's own numbers for one feature: an anchor cell's four corner bytes, sampled as sampleHeights samples them (each corner's
  // footprint, read with its apron), and a rectangle of export art. Either answers null when the scene changed while it was read.
  async function exportCorners(x,z){
    const apron=footprintApron(),seq=serial,r=await((api.readHeights??api.read)({x:x*16,y:z*16,width:16,height:16,apron}));checkHeap(r);
    if(changedSince(seq,{x:x*16-16-apron,y:z*16-16-apron,width:48+2*apron,height:48+2*apron}))return null;
    return [[0,0],[1,0],[0,1],[1,1]].map(([dx,dz])=>Math.round(clamp(cornerHeight(r,(x+dx)*16,(z+dz)*16),0,255)));
  }
  // held: whether the caller already holds the renderer. The deposit and vent fit (features.fitGround) runs inside a frame, which does; the
  // export's feature pack (stream.bakeArt) runs outside the frames and takes it for the draw.
  async function bakeArt(rect,held=true){
    const seq=serial,e=await(held?bake:heldBake)(rect,true),tile=new OffscreenCanvas(rect.width,rect.height),c=tile.getContext('2d');c.drawImage(e.bitmap,0,0);e.bitmap.close?.();
    return changedSince(seq,e.input)?null:{data:c.getImageData(0,0,rect.width,rect.height).data,input:e.input};
  }
  features=await mountMapFeatures({config,canvas:overlay,exportCorners,bakeArt,screenPoint:screen,pick:(x,z)=>pickWorld({x,z}),sample:visibleSample,known,change:act=>{api.mapChanged(act);schedule();},schedule,enabled:()=>api.ready()&&!busy,
    light:()=>renderer.worldSun,lightColors:()=>({sun:renderer.colorOverrides?.sun||null,sky:renderer.colorOverrides?.sky||null,ambient:renderer.variant?.has('ambient')?Number(renderer.variant.get('ambient')):.42}),groundColor:()=>renderer.means?.ground,deselectShapes:()=>{if(api.selection()>=0)api.select?.(-1);}});api.registerFeatures?.(features);
  metadata=mountMapExport({config,canvas,materialsCompiling:()=>renderer.materialsCompiling(),stream:{sampleHeights,exportChunks,bakeArt:rect=>bakeArt(rect,false)},ready:()=>api.ready()&&(!api.canExport||api.canExport())&&!gesture&&!features.busy,revision:()=>api.revision?.()??serial,mapData:api.mapData,features:()=>features,change:()=>{api.mapChanged();},onUpdate:fn=>api.onUpdate?.(fn),busy:setBusy,restore:schedule});api.registerMetadata?.(metadata);
  passability=mountPassability({config,sampleHeightTiles,revision:()=>api.revision?.()??serial,ready:()=>api.ready()&&(!api.canExport||api.canExport())&&!interacting()&&!busy&&!features.busy,mapData:api.mapData,schedule,checkMemory:bytes=>api.checkMemory?.(bytes)});
  // H12: the least the terrain budget must hold besides the fields: the canvases, the bake lattice reserve and one 32 px chunk with the materials.
  // H13: what the paged fields must leave free: the canvas, one canonical chunk's whole working set (every mask layer the world has) and its copy.
  // It was a 32 px chunk's, so the fields took the rest of the budget and the first 512 px bake could not be allocated beside them.
  // The terrain canvas and its overlay share the view's size (resize); the paged fields' budget is the shared one (sculpt-scene.js pagedBudget).
  function colorReserve(){return overview?0:Math.max(0,Math.min(gpuBudget*.4,gpuBudget-512*MB));}
  function minimumBytes({previews=false}={}){
    let previewWorking=finalizing?cacheBytes+blockBytes+(previewLattice?.bytes()??0):0;
    if(previews&&!finalizing&&!overview&&levels&&api.gpuFeedActive?.()){
      const v=state(),width=Math.min(map.width,Math.ceil(v.width/64)*64),height=Math.min(map.height,Math.ceil(v.height/64)*64),options=drawOptions?.()??api.drawOptions?.()??{};
      const request={x:Math.floor((map.width-width)/2),y:Math.floor((map.height-height)/2),width,height,worldSize:config.worldSize??config.size,worldGrid:config.worldGrid??config.grid};
      const sets=(previewLattice?[8,4,2]:[4,2]).map(k=>{const requestLevel={...request,worldGrid:previewGridFor(k*detailLevel(),true)},r=renderer.requiredRegion(requestLevel,options),e=renderer.estimate(r,width,height,api.maskKeys.length,k*detailLevel(),previewRaster(k*detailLevel()));
        if(k*detailLevel()>=4)e.source=previewLattice?.plan(r,weatheredView).peakBytes??0;return e;});
      // Distinct shape lattices keep separate inputs; equal lattices share them.
      // The final reserve already has the voxel pool.
      previewWorking=Math.max(...sets.map(e=>e.source??0))+(previewLattice?sets.reduce((n,e)=>n+e.input,0):Math.max(...sets.map(e=>e.input)))+sets.reduce((n,e)=>n+e.field+e.output+e.rockWeather,0)+Math.max(0,...sets.map(e=>e.loose-(renderer.looseBuffer?.size??0)));
    }
    const b=pagedBudget({gpuMB:0,renderer,chunk:canonicalSize,maskCount:api.maskKeys?.length,view:{width:canvas.width,height:canvas.height},preview:previewReserved,featureBytes:features?.stats?.().imageBytes||0,previewWorking:previewWorking+colorReserve()});
    return previews?b.previewMinimum:b.minimum;
  }
  // The current image owns its pixels independently of these working buffers.
  // Reclaim optional workspace before a whole-map Time request overlaps it.
  function prepareTime(bytes){
    if(suspended||drawing||renderer.busy)return false;
    if(gpuResident()+bytes>gpuBudget)renderer.evict();
    if(gpuResident()+bytes>gpuBudget)previewLattice.trim();
    if(gpuResident()+bytes>gpuBudget)previewLattice.clear();
    return true;
  }
  // The close view's sheets as the checks read them (repro/perf.mjs, zoom.mjs): dirty while a cell in view (off view: any it holds) is owed a
  // final, and the oldest of the bakes behind those cells.
  function cacheSnapshot(){
    const v=state(),current=cellCurrent();
    return [...cache].map(([key,e])=>{
      let from=e,dirty=Boolean(e.dirty||e.weathered&&!(e.weatherRevB>=rev.B));
      if(e.cells){
        const seen=!overview&&intersects(e,v);from=null;dirty=false;
        maskOver(seen?meet(e,v):e,(f,i)=>{const s=e.cells.source[i];if((s||seen)&&!(f===e&&current(e,i)))dirty=true;if(s&&(!from||s.serial<from.serial))from=s;return false;});
      }
      return {key,x:e.x,y:e.y,width:e.width,height:e.height,dirty,serial:from?.serial,rev:from?.rev,shapeRev:from?.shapeRev,weatherRevB:from?.weatherRevB,finalCostMs:from?.finalCostMs,finalCostBudget:from?.finalCostBudget,fit:e.fit,level:e.level??e.scale,scale:e.scale,input:from?.input};
    });
  }
  const result={holdShapes,geometry,inspect,offMap,client,refineWhileHeld:()=>interacting()&&gesture?.type!=='stroke'&&performance.now()-lastInputAt>=250,artPoint:event=>{const p=screen(event);return {x:p.x,y:p.z};},setSuspended,get suspended(){return suspended;},renderer,passability,minimumBytes,prepareTime,foregroundPending,previewWorkPending:()=>Boolean(activeBake?.preview)||draftDue&&performance.now()-lastInputAt<DRAFT_LEAD,gpuWorkPending:()=>drawing||renderer.busy,prepareBackground:bytes=>{if(suspended||drawing||renderer.busy||foregroundPending())return false;if(gpuResident()+bytes>gpuBudget)renderer.evict();return gpuResident()+bytes<=gpuBudget;},schedule,resize,pick,view:state,stats:metrics,heightSample,sampleHeights,exportChunks,setBusy,features,metadata,changed,dirty:()=>lastInput?structuredClone(lastInput):null,recoverMemory,failNextWorkingAllocation:()=>{renderer.failWorkingAllocation=true;},releaseInput:()=>{released=true;schedule();},blockSnapshot:()=>[...blocks.values()].map(({bitmap,...e})=>e),get serial(){return serial;},get rev(){return {...rev};},zoom,idle,debugBake:async(rect,level=1,exportArt=false)=>{await idle();const e=await heldBake(rect,exportArt,undefined,null,level);return e.bitmap;},setBudgets:({gpuMB=gpuBudget/MB,heapMB=heapBudget/MB}={})=>{find('[data-gpu]').value=gpuMB;find('[data-heap]').value=heapMB;budgets({target:find('[data-gpu]')});},resetMetrics:()=>{peakGPU=peakHeap=peakAccountedHeap=0;strokeTimes.length=frameTimes.length=0;},get cacheKeys(){return [...cache.keys()];},cacheSnapshot};
  window.sculptCanvas=result;resize();budgets();return result;
}
