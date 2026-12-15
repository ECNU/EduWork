import React,{useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {layoutMindmap,mindmapTree,MINDMAP_FONT} from '../../lib/mindmap.js'

const button:React.CSSProperties={border:'1px solid var(--dsw-alias-border-l2, #d4dce1)',borderRadius:7,background:'var(--dsw-alias-bg-base, #fff)',color:'var(--dsw-alias-state-business-primary, #344d60)',padding:'6px 9px',font:'inherit',fontSize:12,cursor:'pointer',minHeight:32}
const muted:React.CSSProperties={color:'var(--dsw-alias-label-secondary, #74818b)',fontSize:12,lineHeight:1.55}
type Citation={evidenceId:string;path:string;locator?:string;pageStart?:number;pageEnd?:number;lineStart?:number;lineEnd?:number;fresh?:boolean}
function sourcePosition(source:Citation) {
  const page=source.locator==='page'
  const start=page?source.pageStart:source.lineStart
  if(!Number.isSafeInteger(start)||!start||start<1)return ''
  const end=page?source.pageEnd:source.lineEnd
  const range=end&&Number.isSafeInteger(end)&&end>start?`${start}–${end}`:String(start)
  return page?`PDF 第 ${range} 页`:`第 ${range} 行`
}
const NodeBody=React.memo(function NodeBody({body}:{body:string}) {
  return <div style={{fontSize:14,lineHeight:1.65,overflowWrap:'anywhere',overflowX:'auto'}}>
    <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{img:()=>null,p:({children})=><p style={{margin:'4px 0'}}>{children}</p>}}>{body}</ReactMarkdown>
  </div>
})
type Camera={x:number;y:number;zoom:number}
export function MindMap({artifact,showEvidence,askAI,expanded,expand,memory={},remember=()=>{}}:any) {
  const content=artifact.content,signature=JSON.stringify(content)
  const [collapsed,setCollapsed]=useState<string[]>(memory.collapsed||[]),[selected,setSelected]=useState(memory.selected||''),[mode,setMode]=useState(memory.mode||'map')
  const [headingsOnly,setHeadingsOnly]=useState(Boolean(memory.headingsOnly))
  const detail=useRef<HTMLElement>(null),revealDetail=useRef(false)
  const outlinePanel=useRef<HTMLElement>(null),outlineOffset=useRef(memory.outlineOffset||0)
  const [camera,setCamera]=useState<Camera>(memory.camera||{x:0,y:0,zoom:1}),[size,setSize]=useState({width:0,height:0})
  const [error,setError]=useState('')
  const svg=useRef<SVGSVGElement>(null),container=useRef<HTMLDivElement>(null),restore=useRef(true),callbacks=useRef({remember,askAI,showEvidence})
  callbacks.current={remember,askAI,showEvidence}
  const drag=useRef<{x:number;y:number;camera:Camera;pointer:number;moved:boolean}|null>(null),suppress=useRef(false)
  const tree=useMemo(()=>mindmapTree(content),[signature])
  const layout=useMemo(()=>layoutMindmap(content,{collapsed}),[signature,collapsed])
  const sources=useMemo(()=>{
    const index=new Map<string,Citation>()
    for(const source of artifact.citations||[])if(source?.evidenceId&&source.path&&sourcePosition(source))index.set(source.evidenceId,source)
    return index
  },[artifact.citations])
  const selectedNode=tree.byId.get(selected)
  const focusId=layout.nodes.some(node=>node.id===selected)?selected:layout.rootId
  const fit=()=>{const zoom=Math.max(.03,Math.min((size.width-20)/layout.width,(size.height-20)/layout.height,1.2));return {zoom,x:(size.width-layout.width*zoom)/2,y:(size.height-layout.height*zoom)/2}}
  useLayoutEffect(()=>{
    const element=container.current;if(!element)return
    const measure=()=>{const box=element.getBoundingClientRect();setSize(previous=>previous.width===box.width&&previous.height===box.height?previous:{width:box.width,height:box.height})}
    measure();const observer=new ResizeObserver(measure);observer.observe(element);return()=>observer.disconnect()
  },[mode])
  useEffect(()=>{
    if(!size.width||!size.height)return
    if(restore.current&&memory.camera&&memory.width===size.width&&memory.height===size.height)setCamera(memory.camera)
    else {
      // Keep initial labels readable. Fitting the entire tree is an explicit
      // overview action; narrow panels can pan or expand the reading surface.
      const focus=layout.nodes.find(node=>node.id===focusId)!,zoom=Math.max(.8,Math.min(1,fit().zoom))
      setCamera({zoom,x:size.width/2-(focus.x+focus.width/2)*zoom,y:size.height/2-(focus.y+focus.height/2)*zoom})
    }
    restore.current=false
  },[layout,size])
  const rememberView=()=>callbacks.current.remember({selected,collapsed,mode,headingsOnly,outlineOffset:outlineOffset.current,camera,width:size.width||memory.width,height:size.height||memory.height})
  useEffect(()=>{
    if(size.width||mode==='outline')rememberView()
  },[selected,collapsed,mode,headingsOnly,camera,size])
  useLayoutEffect(()=>{
    if(outlinePanel.current)outlinePanel.current.scrollTop=outlineOffset.current
  },[mode])
  useLayoutEffect(()=>{
    if(revealDetail.current)detail.current?.scrollIntoView({block:'nearest'})
    revealDetail.current=false
  },[selected])
  const zoomAt=(factor:number,x=size.width/2,y=size.height/2)=>setCamera(current=>{
    const zoom=Math.min(4,Math.max(.03,current.zoom*factor)),ratio=zoom/current.zoom
    return {zoom,x:x-(x-current.x)*ratio,y:y-(y-current.y)*ratio}
  })
  useEffect(()=>{
    const element=svg.current;if(!element)return
    const wheel=(event:WheelEvent)=>{
      event.preventDefault();const box=element.getBoundingClientRect()
      zoomAt(event.deltaY<0?1.15:1/1.15,event.clientX-box.left,event.clientY-box.top)
    }
    element.addEventListener('wheel',wheel,{passive:false});return()=>element.removeEventListener('wheel',wheel)
  },[mode,size])
  const toggle=(id:string)=>setCollapsed(current=>current.includes(id)?current.filter(value=>value!==id):[...current,id])
  const choose=(id:string,focus=false)=>{
    revealDetail.current=mode==='map'&&id!==selected
    setSelected(id)
    if(focus){const node=layout.nodes.find(node=>node.id===id);if(node)setCamera(current=>({...current,x:size.width/2-(node.x+node.width/2)*current.zoom,y:size.height/2-(node.y+node.height/2)*current.zoom}));Array.from(svg.current?.querySelectorAll<SVGGElement>('[data-mindmap-node]')||[]).find(node=>node.dataset.nodeId===id)?.focus({preventScroll:true})}
  }
  const keyboard=(event:React.KeyboardEvent,id:string)=>{
    const node=tree.byId.get(id),index=layout.nodes.findIndex(item=>item.id===id)
    if(event.key==='Enter'){event.preventDefault();choose(id);return}
    if(event.key===' '){event.preventDefault();if(node?.children.length)toggle(id);return}
    if(!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home'].includes(event.key))return
    event.preventDefault()
    if(event.key==='ArrowRight'&&node?.children.length){if(collapsed.includes(id))toggle(id);else choose(node.children[0].id,true)}
    else if(event.key==='ArrowLeft'&&node){if(node.children.length&&!collapsed.includes(id))toggle(id);else if(node.parentId)choose(node.parentId,true)}
    else choose(event.key==='Home'?layout.rootId:layout.nodes[Math.max(0,Math.min(layout.nodes.length-1,index+(event.key==='ArrowUp'?-1:1)))].id,true)
  }
  const run=async(fn:()=>Promise<any>)=>{setError('');try{await fn()}catch(error:any){setError(error.message||String(error))}}
  const description=(node:any)=>{
    const body=node.body.trim()
    const citations=Array.from(new Set<string>(Array.isArray(node.evidenceIds)?node.evidenceIds:[]))
      .map(id=>sources.get(id)).filter((source):source is Citation=>Boolean(source))
    const leaf=!node.children.length
    const missing=leaf?[!body&&'暂无说明',!citations.length&&'暂无可核验来源'].filter(Boolean).join(' · '):''
    return <>
      {body&&<NodeBody body={body}/>}
      {missing&&<p style={{...muted,margin:'4px 0'}}>{missing}</p>}
      {citations.length>0&&<div data-mindmap-sources style={{display:'flex',flexWrap:'wrap',gap:6,margin:'6px 0'}}>
        {citations.map(source=>{
          const location=sourcePosition(source)
          return <button key={source.evidenceId} type="button" style={{...button,maxWidth:'100%',textAlign:'left',whiteSpace:'normal',overflowWrap:'anywhere'}}
            onClick={()=>{rememberView();void run(()=>callbacks.current.showEvidence(source))}}>
            {source.path} · {location}{source.fresh===false&&' · 原文未核对'}
          </button>
        })}
      </div>}
    </>
  }
  const ask=(id:string)=><button type="button" style={button} onClick={()=>void run(()=>callbacks.current.askAI(id))}>围绕此节点提问</button>
  const outline=(node:any,depth:number):React.ReactNode=>{
    const active=selected===node.id
    return <li key={node.id} data-outline-node={node.id} style={{margin:headingsOnly?0:'8px 0',overflowWrap:'anywhere'}}>
      <button type="button" aria-pressed={active} onClick={()=>setSelected(active?'':node.id)}
        style={{...button,border:0,background:'transparent',padding:'3px 0',textAlign:'left',fontSize:depth?14:16,fontWeight:active||!depth?700:600,whiteSpace:'normal',overflowWrap:'anywhere',maxWidth:'100%'}}>{node.label}</button>
      {(!headingsOnly||active)&&description(node)}
      {active&&ask(node.id)}
      {node.children.length>0&&<ul style={{listStyle:'none',margin:0,padding:0,paddingInlineStart:depth<6?12:0,borderInlineStart:depth<6?'1px solid var(--dsw-alias-border-l2, #dce3e8)':undefined}}>
        {node.children.map((child:any)=>outline(child,depth+1))}
      </ul>}
    </li>
  }
  return <div data-mindmap-view>
    <div style={{display:'flex',gap:6,flexWrap:'wrap',alignItems:'center',marginBottom:10}}>
      <button style={button} aria-pressed={mode==='map'} onClick={()=>setMode('map')}>思维导图</button><button style={button} aria-pressed={mode==='outline'} onClick={()=>setMode('outline')}>文字大纲</button>
      {mode==='outline'&&<label style={{display:'inline-flex',alignItems:'center',gap:4,fontSize:13,cursor:'pointer'}}>
        <input type="checkbox" checked={headingsOnly} onChange={event=>{setHeadingsOnly(event.target.checked);setSelected('')}}/>仅看标题
      </label>}
      {!expanded&&expand&&<button style={{...button,marginLeft:'auto'}} onClick={expand}>展开阅读导图</button>}
    </div>
    {mode==='map'?<>
      <div style={{display:'flex',gap:6,flexWrap:'wrap',alignItems:'center',marginBottom:8}}>
        <button style={button} aria-label="缩小导图" onClick={()=>zoomAt(1/1.25)}>−</button><output aria-label="导图缩放比例" style={{fontSize:11,minWidth:35,textAlign:'center'}}>{Math.round(camera.zoom*100)}%</output><button style={button} aria-label="放大导图" onClick={()=>zoomAt(1.25)}>+</button>
        <button style={button} onClick={()=>setCamera(fit())}>适应视图</button><button style={button} onClick={()=>setCollapsed([])}>展开全部</button><button style={button} onClick={()=>{setCollapsed(tree.nodes.filter(node=>node.parentId&&node.children.length).map(node=>node.id));setSelected('')}}>收起分支</button>
      </div>
      <p style={{...muted,margin:'6px 0'}}>{layout.total} 个节点 · 点击节点查看说明和来源，切换到「文字大纲」可逐条阅读。</p>
      <div ref={container} style={{height:'clamp(300px,52vh,640px)',minWidth:0,border:'1px solid var(--dsw-alias-border-l2,#dce3e8)',borderRadius:10,overflow:'hidden',background:'var(--dsw-alias-bg-base,#fff)'}}>
        <svg ref={svg} data-mindmap-canvas data-zoom={camera.zoom} data-pan-x={camera.x} data-pan-y={camera.y} data-visible-nodes={layout.nodes.length} data-total-nodes={layout.total}
          role="group" aria-label={`${artifact.title}，思维导图。点击节点查看详情；方向键选择节点，空格折叠分支。`} viewBox={`0 0 ${size.width||1} ${size.height||1}`} style={{width:'100%',height:'100%',display:'block',touchAction:'none',cursor:'grab'}}
          onPointerDown={event=>{if(event.button!==0)return;suppress.current=false;drag.current={x:event.clientX,y:event.clientY,camera,pointer:event.pointerId,moved:false}}}
          onPointerMove={event=>{const start=drag.current;if(!start||event.pointerId!==start.pointer)return;const dx=event.clientX-start.x,dy=event.clientY-start.y;if(!start.moved&&Math.hypot(dx,dy)<4)return;start.moved=true;suppress.current=true;event.currentTarget.setPointerCapture(event.pointerId);setCamera({...start.camera,x:start.camera.x+dx,y:start.camera.y+dy})}}
          onPointerUp={event=>{if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);drag.current=null}}
          onPointerCancel={()=>{drag.current=null}}>
          <g transform={`translate(${camera.x} ${camera.y}) scale(${camera.zoom})`}>
            {layout.edges.map(edge=><path key={edge.childId} data-mindmap-edge data-parent-id={edge.parentId} data-child-id={edge.childId} d={edge.path} stroke="var(--dsw-alias-label-tertiary,#74818b)" strokeWidth={2} fill="none"/>)}
            {layout.nodes.map(node=><g key={node.id} data-mindmap-node data-node-id={node.id} data-parent-id={node.parentId} role="button" aria-label={node.label} aria-pressed={selected===node.id} aria-expanded={node.childCount? !node.collapsed:undefined} tabIndex={node.id===focusId?0:-1}
              onClick={()=>{if(!suppress.current)choose(node.id)}} onDoubleClick={()=>{if(node.childCount)toggle(node.id)}} onKeyDown={event=>keyboard(event,node.id)} style={{cursor:'pointer',outlineOffset:4}}>
              <title>{node.label}</title><rect x={node.x} y={node.y} width={node.width} height={node.height} rx={12} fill={node.depth===0?'var(--dsw-alias-state-business-primary,#3777ba)':selected===node.id?'var(--dsw-alias-interactive-bg-active,#eaf2f7)':'var(--dsw-alias-bg-layer-2,#f9fafb)'} stroke={selected===node.id?'var(--dsw-alias-state-business-primary,#3777ba)':'var(--dsw-alias-border-l2,#74818b)'} strokeWidth={selected===node.id?3:1.5}/>
              <text x={node.x+14} y={node.y+18+node.fontSize} fill={node.depth===0?'var(--dsw-alias-label-primary-inverted,#fff)':'var(--dsw-alias-label-primary,#263642)'} fontFamily={MINDMAP_FONT} fontSize={node.fontSize} fontWeight={node.depth<2?600:400} style={{userSelect:'none'}}>{node.lines.map((line:string,index:number)=><tspan key={index} x={node.x+14} dy={index?node.fontSize+6:0}>{line}</tspan>)}</text>
              {node.childCount>0&&<g aria-hidden="true" onClick={event=>{event.stopPropagation();if(!suppress.current)toggle(node.id)}}><circle cx={node.x+node.width-4} cy={node.y+node.height-4} r={10} fill="var(--dsw-alias-bg-base,#fff)" stroke="var(--dsw-alias-state-business-primary,#3777ba)"/><text x={node.x+node.width-4} y={node.y+node.height} textAnchor="middle" fill="var(--dsw-alias-state-business-primary,#3777ba)" fontSize={14}>{node.collapsed?'+':'−'}</text></g>}
            </g>)}
          </g>
        </svg>
      </div>
      {selectedNode&&<section ref={detail} data-mindmap-node-detail style={{border:'1px solid var(--dsw-alias-border-l2, #dce3e8)',borderRadius:10,padding:14,marginTop:12,overflowWrap:'anywhere'}}>
        <div style={{display:'flex',alignItems:'start',gap:8}}><strong style={{flex:1}}>{selectedNode.label}</strong><button style={button} aria-label="关闭节点详情" onClick={()=>setSelected('')}>×</button></div>
        {description(selectedNode)}
        <div style={{display:'flex',gap:6,flexWrap:'wrap',marginTop:8}}>
          {selectedNode.children.length>0&&<button style={button} onClick={()=>toggle(selectedNode.id)}>{collapsed.includes(selectedNode.id)?'展开子节点':'收起子节点'}</button>}
          {ask(selectedNode.id)}
        </div>
      </section>}
      <p style={{...muted,margin:'7px 0'}}>拖动查看分支，滚轮缩放。使用「适应视图」查看全图。导出图片包含全部节点标题，文字大纲 MD 保留说明和来源。</p>
    </>:<>
      <p style={{...muted,margin:'6px 0'}}>{headingsOnly?'点击标题查看说明和来源。':'点击标题可围绕该节点提问。'}{Array.from(sources.values()).some(source=>source.locator==='page')&&'页码按 PDF 文件顺序计算，可能与书中页码不同。'}</p>
      <nav ref={outlinePanel} data-mindmap-outline aria-label="思维导图文字大纲"
        onScroll={event=>{outlineOffset.current=event.currentTarget.scrollTop}}
        style={{maxHeight:'60vh',overflow:'auto',background:'var(--dsw-alias-bg-layer-2, #f7f9fa)',borderRadius:8,padding:'6px 12px'}}>
        <ul style={{listStyle:'none',margin:0,padding:0}}>{tree.roots.map(root=>outline(root,0))}</ul>
      </nav>
    </>}
    {error&&<p role="alert" style={{color:'var(--dsw-alias-state-error-primary, #a02932)'}}>{error}</p>}
  </div>
}
