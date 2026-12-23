// What the map view's final pictures hold, and which ground the next bakes draw.
//
// The view keeps its final pixels in sheets: pictures on a fixed grid (512 px), so they are found again when the view scrolls back and let go
// one at a time when memory is short. What a bake draws is not tied to that grid. Each sheet knows, for every CELL x CELL px cell, the bake its
// pixels came from and whether an edit has reached the cell since, so a bake covers just the cells the view needs. A pixel's color does not
// depend on the rectangle it was drawn in (CLAUDE.md rule 12, repro/regional.mjs), so a larger rectangle is only cheaper: every bake also
// computes the terrain around its rectangle, and one bake pays for that once.
export const CELL=32;

// One sheet's cells: source is the bake that drew each (null: not drawn yet), serial the change it was drawn at.
export function createCells(x,y,width,height){
  const nx=Math.ceil(width/CELL),ny=Math.ceil(height/CELL),n=nx*ny;
  return {x,y,width,height,nx,ny,source:new Array(n).fill(null),stale:new Uint8Array(n).fill(1),serial:new Float64Array(n)};
}
// Calls fn(index, x, y) for every cell that touches rect.
export function eachCell(cells,rect,fn){
  const x0=Math.max(0,Math.floor((rect.x-cells.x)/CELL)),y0=Math.max(0,Math.floor((rect.y-cells.y)/CELL));
  const x1=Math.min(cells.nx,Math.ceil((rect.x+rect.width-cells.x)/CELL)),y1=Math.min(cells.ny,Math.ceil((rect.y+rect.height-cells.y)/CELL));
  for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++)fn(y*cells.nx+x,cells.x+x*CELL,cells.y+y*CELL);
}
// Gives the cells in rect to a bake. A source counts the cells it still owns (count); drop(source) is called for one that lost its last.
export function claimCells(cells,rect,source,serial,drop=()=>{}){
  eachCell(cells,rect,i=>{
    const prior=cells.source[i];
    if(prior!==source){source.count=(source.count??0)+1;cells.source[i]=source;if(prior&&--prior.count===0)drop(prior);}
    cells.stale[i]=0;cells.serial[i]=serial;
  });
}
export function dropCells(cells,drop=()=>{}){
  for(let i=0;i<cells.source.length;i++){const s=cells.source[i];cells.source[i]=null;cells.stale[i]=1;if(s&&--s.count===0)drop(s);}
}
// Marks the cells whose picture reads anything in rect (all of them without one). A source's apron is how far beyond a pixel its picture
// reads: {left, top, right, bottom}. touched(source, fresh) is called for each such cell; fresh when it was not stale before.
export function staleCells(cells,rect,touched=()=>{},only=null){
  for(let i=0;i<cells.source.length;i++){
    const s=cells.source[i];if(!s||only&&s!==only)continue;
    if(rect){
      const x=cells.x+(i%cells.nx)*CELL,y=cells.y+Math.floor(i/cells.nx)*CELL,a=s.apron;
      if(rect.x>=x+CELL+a.right||rect.x+rect.width<=x-a.left||rect.y>=y+CELL+a.bottom||rect.y+rect.height<=y-a.top)continue;
    }
    const fresh=!cells.stale[i];cells.stale[i]=1;touched(s,fresh);
  }
}

// ---- masks of cells over a rectangle of the map
export function cellGrid(view,bounds,grow=0){
  const x0=Math.max(0,Math.floor((view.x-grow)/CELL)),y0=Math.max(0,Math.floor((view.y-grow)/CELL));
  const x1=Math.ceil(Math.min(bounds.width,view.x+view.width+grow)/CELL),y1=Math.ceil(Math.min(bounds.height,view.y+view.height+grow)/CELL);
  const nx=Math.max(0,x1-x0),ny=Math.max(0,y1-y0);
  return {x:x0*CELL,y:y0*CELL,nx,ny,bounds,mask:new Uint8Array(nx*ny),count:0};
}
const cellsRect=(grid,x0,y0,x1,y1)=>{
  const x=grid.x+x0*CELL,y=grid.y+y0*CELL;
  return {x,y,width:Math.min(grid.bounds.width,grid.x+x1*CELL)-x,height:Math.min(grid.bounds.height,grid.y+y1*CELL)-y};
};
// The mask's cells as few rectangles: runs along the rows, joined with an equal run above.
export function maskRects(grid){
  const {nx,ny,mask}=grid,out=[];let open=[];
  for(let y=0;y<ny;y++){
    const next=[];let k=0;
    for(let x=0;x<nx;){
      if(!mask[y*nx+x]){x++;continue;}
      let end=x+1;while(end<nx&&mask[y*nx+end])end++;
      while(k<open.length&&open[k].x0<x)k++;
      if(k<open.length&&open[k].x0===x&&open[k].x1===end){open[k].y1=y+1;next.push(open[k]);}
      else{const run={x0:x,x1:end,y0:y,y1:y+1};out.push(run);next.push(run);}
      x=end;
    }
    open=next;
  }
  return out.map(r=>cellsRect(grid,r.x0,r.y0,r.x1,r.y1));
}
// A bake's cost in pixels, up to a factor: its rectangle and the ground around it that it computes too. MARGIN is fitted to timed bakes of
// 480 x 320 to 1224 x 1045 px (Green, M3 Pro: 22 to 115 ms).
const MARGIN=110;
export const bakeCost=r=>(r.width+MARGIN)*(r.height+MARGIN);
// The rectangles to bake for the mask's cells: one round them all, cut in two where the ground left out saves more than the second bake's own
// surroundings cost; or the mask's own rectangles, where those are cheaper (the ring around a view: no one cut of it saves anything).
export function coverRects(grid){
  const {nx,mask}=grid,cost=b=>bakeCost({width:(b.x1-b.x0)*CELL,height:(b.y1-b.y0)*CELL}),out=[],sum=l=>l.reduce((n,r)=>n+bakeCost(r),0);
  const join=(a,b)=>!a?b:!b?a:{x0:Math.min(a.x0,b.x0),y0:Math.min(a.y0,b.y0),x1:Math.max(a.x1,b.x1),y1:Math.max(a.y1,b.y1)};
  const cut=box=>{
    // The extent of each column's and each row's cells, joined from both ends, gives both halves of every cut.
    const w=box.x1-box.x0,h=box.y1-box.y0,cols=new Array(w).fill(null),rows=new Array(h).fill(null);
    for(let y=box.y0;y<box.y1;y++)for(let x=box.x0;x<box.x1;x++)if(mask[y*nx+x]){
      const c=cols[x-box.x0]??={x0:x,x1:x+1,y0:y,y1:y+1};c.y1=y+1;
      const r=rows[y-box.y0]??={x0:x,x1:x+1,y0:y,y1:y+1};r.x1=x+1;
    }
    const whole=cols.reduce(join,null);if(!whole)return;
    let best=null,least=cost(whole)*.97;
    for(const lines of [cols,rows]){
      const after=new Array(lines.length+1).fill(null);for(let i=lines.length-1;i>=0;i--)after[i]=join(after[i+1],lines[i]);
      let before=null;
      for(let i=1;i<lines.length;i++){before=join(before,lines[i-1]);if(!before||!after[i])continue;const c=cost(before)+cost(after[i]);if(c<least){least=c;best=[before,after[i]];}}
    }
    if(best)best.forEach(cut);else out.push(whole);
  };
  cut({x0:0,y0:0,x1:grid.nx,y1:grid.ny});
  const cuts=out.map(b=>cellsRect(grid,b.x0,b.y0,b.x1,b.y1)),runs=maskRects(grid);
  return sum(runs)<sum(cuts)?runs:cuts;
}
// A rectangle cut into a grid of pieces that each pass fits(rect), the cheapest such grid to bake; null when single cells do not.
export function splitRect(rect,fits){
  if(fits(rect))return [rect];
  const nx=Math.ceil(rect.width/CELL),ny=Math.ceil(rect.height/CELL),grids=[],line=(cells,n,i)=>Math.floor(i*cells/n)*CELL;
  if(!fits({x:rect.x,y:rect.y,width:Math.min(CELL,rect.width),height:Math.min(CELL,rect.height)}))return null;
  for(let a=1;a<=nx;a++)for(let b=1;b<=ny;b++)if(a*b>1)grids.push([a,b,a*b*bakeCost({width:rect.width/a,height:rect.height/b})]);
  grids.sort((p,q)=>p[2]-q[2]);
  for(const [a,b]of grids){
    const pieces=[];
    cut:for(let j=0;j<b;j++)for(let i=0;i<a;i++){
      const x=line(nx,a,i),y=line(ny,b,j),piece={x:rect.x+x,y:rect.y+y,width:Math.min(rect.width,line(nx,a,i+1))-x,height:Math.min(rect.height,line(ny,b,j+1))-y};
      if(!fits(piece))break cut;
      pieces.push(piece);
    }
    if(pieces.length===a*b)return pieces;
  }
  return null;
}
// The mask's cells within one rectangle, or null when it has none.
export function maskBounds(grid){
  let x0=Infinity,y0=Infinity,x1=-1,y1=-1;
  for(let y=0;y<grid.ny;y++)for(let x=0;x<grid.nx;x++)if(grid.mask[y*grid.nx+x]){x0=Math.min(x0,x);x1=Math.max(x1,x+1);y0=Math.min(y0,y);y1=Math.max(y1,y+1);}
  return x1<0?null:cellsRect(grid,x0,y0,x1,y1);
}
