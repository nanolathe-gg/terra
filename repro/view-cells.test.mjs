// The view's cells (sculpt-view-cells.js): what an edit makes stale, and that the bakes planned for stale ground cover all of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {CELL,createCells,eachCell,claimCells,dropCells,staleCells,cellGrid,maskRects,maskBounds,coverRects,splitRect} from '../sculpt-view-cells.js';

const bounds={width:4096,height:4096},apron={left:100,top:40,right:100,bottom:200};
const fill=(grid,test)=>{for(let y=0;y<grid.ny;y++)for(let x=0;x<grid.nx;x++)if(test(x,y)){grid.mask[y*grid.nx+x]=1;grid.count++;}return grid;};
const inside=(r,x,y)=>x>=r.x&&x<r.x+r.width&&y>=r.y&&y<r.y+r.height;
const random=seed=>()=>(seed=Math.imul(seed^seed>>>15,2246822519)+0x9e3779b9|0,(seed>>>0)/2**32);

test('a bake owns the cells of its rectangle, and is dropped with its last one',()=>{
  const cells=createCells(512,0,512,512),a={apron},b={apron},dropped=[];
  claimCells(cells,{x:0,y:0,width:640,height:512},a,3,s=>dropped.push(s));
  assert.equal(a.count,4*16);assert.equal(cells.stale.reduce((n,s)=>n+s,0),12*16);
  claimCells(cells,{x:512,y:0,width:64,height:512},b,4,s=>dropped.push(s));
  assert.equal(a.count,2*16);assert.equal(b.count,2*16);assert.deepEqual(dropped,[]);
  claimCells(cells,{x:512,y:0,width:512,height:512},b,5,s=>dropped.push(s));
  assert.deepEqual(dropped,[a]);assert.equal(b.count,256);
  dropCells(cells,s=>dropped.push(s));assert.deepEqual(dropped,[a,b]);
});
test('an edit makes stale exactly the cells whose reads reach it',()=>{
  const cells=createCells(0,0,512,512),s={apron},edit={x:300,y:300,width:10,height:10};
  claimCells(cells,{x:0,y:0,width:512,height:512},s,1);
  let fresh=0;staleCells(cells,edit,(source,f)=>{assert.equal(source,s);fresh+=f;});
  eachCell(cells,cells,(i,x,y)=>{
    const reads={x0:x-apron.left,y0:y-apron.top,x1:x+CELL+apron.right,y1:y+CELL+apron.bottom};
    assert.equal(Boolean(cells.stale[i]),reads.x0<310&&reads.x1>300&&reads.y0<310&&reads.y1>300,`${x},${y}`);
  });
  assert.equal(fresh,cells.stale.reduce((n,v)=>n+v,0));
  staleCells(cells,edit,(source,f)=>assert.equal(f,false));
  staleCells(cells,null);assert.ok(cells.stale.every(Boolean));
});
test('a fractional view is covered out to whole cells and stops at the map',()=>{
  const g=cellGrid({x:33.5,y:4000.25,width:70,height:200},bounds);
  assert.deepEqual([g.x,g.y,g.nx,g.ny],[32,4000,3,3]);
  assert.equal(cellGrid({x:33.5,y:0,width:70,height:70},{width:100,height:4096}).nx,3);
});
test('mask rectangles hold the masked cells once each',()=>{
  const next=random(7);
  for(let run=0;run<50;run++){
    const g=fill(cellGrid({x:64,y:96,width:640,height:480},bounds),()=>next()<.6),rects=maskRects(g);
    for(let y=0;y<g.ny;y++)for(let x=0;x<g.nx;x++)assert.equal(rects.filter(r=>inside(r,g.x+x*CELL,g.y+y*CELL)).length,g.mask[y*g.nx+x]);
  }
  assert.equal(maskRects(fill(cellGrid({x:0,y:0,width:1024,height:640},bounds),()=>true)).length,1);
});
test('the planned bakes cover every stale cell',()=>{
  const next=random(11);
  for(let run=0;run<50;run++){
    const p=next(),g=fill(cellGrid({x:0,y:0,width:1312,height:1056},bounds),()=>next()<p*p*.1),rects=coverRects(g);
    for(let y=0;y<g.ny;y++)for(let x=0;x<g.nx;x++)if(g.mask[y*g.nx+x])assert.ok(rects.some(r=>inside(r,g.x+x*CELL,g.y+y*CELL)));
  }
  assert.deepEqual(coverRects(cellGrid({x:0,y:0,width:640,height:640},bounds)),[]);
});
test('the ring around a view is planned without the view',()=>{
  const g=cellGrid({x:0,y:0,width:2272,height:2080},bounds),rects=coverRects(fill(g,(x,y)=>x<16||x>=55||y<16||y>=49));
  assert.equal(rects.length,4);assert.equal(rects.reduce((n,r)=>n+r.width*r.height,0),g.count*CELL*CELL);
});
test('a rectangle is cut into pieces that fit, cover it once and are not slivers',()=>{
  for(const [w,h,limit]of [[1248,1088,768*1024],[1952,2112,512*512],[4992,4224,768*1024],[1952,128,512*512],[100,1000,256*256]]){
    const rect={x:64,y:32,width:w,height:h},pieces=splitRect(rect,r=>r.width*r.height<=limit),least=Math.ceil(w*h/limit);
    assert.equal(pieces.reduce((n,r)=>n+r.width*r.height,0),w*h);
    assert.ok(pieces.every(r=>r.width*r.height<=limit&&r.x>=64&&r.y>=32&&r.x+r.width<=64+w&&r.y+r.height<=32+h&&(r.x-64)%CELL===0&&(r.y-32)%CELL===0));
    assert.ok(pieces.length<=Math.ceil(least*1.35),`${w}x${h}: ${pieces.length} of at least ${least}`);
    if(least>1&&Math.max(w,h)<=4*Math.min(w,h))assert.ok(pieces.every(r=>Math.max(r.width,r.height)<=4*Math.min(r.width,r.height)));
  }
  assert.equal(splitRect({x:0,y:0,width:640,height:640},()=>false),null);
});
test('the bounds of a mask hold its cells and no more',()=>{
  assert.deepEqual(maskBounds(fill(cellGrid({x:64,y:64,width:640,height:640},bounds),(x,y)=>x>=2&&x<5&&y===3)),{x:128,y:160,width:96,height:32});
  assert.equal(maskBounds(cellGrid({x:0,y:0,width:640,height:640},bounds)),null);
});
test('ground a diagonal scroll exposes is two strips, not the whole view, and a whole view is one rectangle',()=>{
  const view={x:0,y:0,width:1312,height:1056},area=l=>l.reduce((n,r)=>n+r.width*r.height,0);
  const strips=coverRects(fill(cellGrid(view,bounds),(x,y)=>x>=39||y>=31));
  assert.equal(strips.length,2);assert.ok(area(strips)<.15*view.width*view.height);
  assert.deepEqual(coverRects(fill(cellGrid(view,bounds),()=>true)),[view]);
  assert.equal(coverRects(fill(cellGrid(view,bounds),(x,y)=>(x+y)%7!==0)).length,1);
});
