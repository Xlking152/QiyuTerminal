import * as T from '../../../node_modules/three/build/three.module.js';
export function graph(canvas,rows,select){
 const scene=new T.Scene(),camera=new T.PerspectiveCamera(45,1,.1,100);
 const renderer=new T.WebGLRenderer({canvas,antialias:true,alpha:true});
 const cloud=new T.Group();scene.add(cloud);
 const shape=new T.SphereGeometry(.095,24,18),assets=[];
 const light=new T.DirectionalLight(0xffffff,2.8);light.position.set(1,2,3);scene.add(light,new T.AmbientLight(0xb9e5ff,1.5));
 const stars=new T.BufferGeometry(),coords=[];
 for(let i=0;i<1600;i++)coords.push(Math.sin(i*993.33)*10,Math.cos(i*i*2.49)*7,-3-i%17*.18);
 stars.setAttribute('position',new T.Float32BufferAttribute(coords,3));
 const dust=new T.PointsMaterial({size:.017,color:0x8adaff,transparent:true,opacity:.62});
 scene.add(new T.Points(stars,dust));assets.push(stars,dust);
 const ring=new T.TorusGeometry(2.4,.004,5,110),rim=new T.MeshBasicMaterial({color:0x70ddff,transparent:true,opacity:.26});
 assets.push(ring,rim);
 for(let i=0;i<4;i++){
  const o=new T.Mesh(ring,rim);o.scale.set(1.1,1-i*.22,1);o.rotation.z=i*.38-.5;scene.add(o)
 }
 const makeSprite=(paint,w,h)=>{
  const c=document.createElement('canvas');c.width=w;c.height=h;paint(c.getContext('2d'));
  const map=new T.CanvasTexture(c);map.colorSpace=T.SRGBColorSpace;
  const mat=new T.SpriteMaterial({map,depthWrite:false,transparent:true});assets.push(mat,map);
  return new T.Sprite(mat)
 };
 rows.forEach((r,i)=>{
  const color=r.candidate?'#ffd37b':r.origin==='原生资料纳入'?'#c69cff':'#55f7ff';
  const material=new T.MeshPhongMaterial({color,emissive:color,emissiveIntensity:.36,shininess:50});assets.push(material);
  const obj=new T.Mesh(shape,material), y=1-(i+.5)*2/rows.length, radius=Math.sqrt(1-y*y),angle=i*2.39996;
  obj.position.set(radius*Math.cos(angle),y,radius*Math.sin(angle)).multiplyScalar(rows.length===1?0:2);
  const glow=makeSprite(c=>{const g=c.createRadialGradient(64,64,0,64,64,64);g.addColorStop(0,color);g.addColorStop(.35,color+'66');g.addColorStop(1,color+'00');c.fillStyle=g;c.fillRect(0,0,128,128)},128,128);
  glow.scale.setScalar(.84);obj.add(glow);
  if(i<12){
   const label=makeSprite(c=>{c.fillStyle='#032337eb';c.beginPath();c.roundRect(0,0,320,64,20);c.fill();c.fillStyle='white';c.textAlign='center';c.font='bold 30px Microsoft YaHei UI';c.fillText(r.title.slice(0,10),160,43,296)},320,64);
   label.position.y=.24;label.scale.set(1.45,.29,1);obj.add(label)
  }
  obj.userData.row=r;cloud.add(obj);
 });
 const points=[],byId=new Map(cloud.children.map(o=>[o.userData.row.id,o.position]));
 for(const r of rows)if(r.parent&&byId.has(r.parent.id))points.push(byId.get(r.id),byId.get(r.parent.id));
 const lines=new T.LineSegments(new T.BufferGeometry().setFromPoints(points),new T.LineBasicMaterial({color:0x5cdacc}));
 cloud.add(lines);
 function draw(){renderer.render(scene,camera)}
 function reset(){camera.position.set(0,0,7);cloud.rotation.set(0,0,0);draw()}
 const observer=new ResizeObserver(()=>{
 const {clientWidth:w,clientHeight:h}=canvas;if(!w||!h)return;
 renderer.setSize(w,h,false);camera.aspect=w/h;camera.fov=camera.aspect<1?62:48;camera.updateProjectionMatrix();draw()
 });
 observer.observe(canvas);reset();
 canvas.oncontextmenu=e=>e.preventDefault();
 canvas.onpointerdown=e=>canvas.setPointerCapture(e.pointerId);
 canvas.onpointermove=e=>{
 if(!e.buttons)return;
 if(e.buttons===2){camera.position.x-=e.movementX*.01;camera.position.y+=e.movementY*.01}
 else{cloud.rotation.y+=e.movementX*.01;cloud.rotation.x+=e.movementY*.01}
 draw()
 };
 canvas.zoom=delta=>{camera.position.z=T.MathUtils.clamp(camera.position.z+delta,2.5,16);draw()};
 canvas.turn=()=>{cloud.rotation.y+=.45;draw()};
 canvas.onwheel=e=>{e.preventDefault();camera.position.z=T.MathUtils.clamp(camera.position.z+e.deltaY*.005,2.5,16);draw()};
 canvas.ondblclick=reset;
 canvas.onclick=e=>{
 const ray=new T.Raycaster();
 ray.setFromCamera({x:e.offsetX/canvas.clientWidth*2-1,y:1-e.offsetY/canvas.clientHeight*2},camera);
 const hit=ray.intersectObjects(cloud.children,false).find(x=>x.object.userData.row);if(hit?.object.userData.row)select(hit.object.userData.row);
 };
 return ()=>{observer.disconnect();lines.geometry.dispose();lines.material.dispose();shape.dispose();for(const a of assets)a.dispose();renderer.dispose();renderer.forceContextLoss();canvas.remove()}
}
