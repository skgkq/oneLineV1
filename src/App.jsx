import { useState, useMemo } from "react";

// ══════════════════════════════════════════════════════════════════
//  一号线日/周排产系统  v3
//  一台混合锅 · 多型号 · 班次约束 · 换产/清桨/AGV约束 · 工单输出
// ══════════════════════════════════════════════════════════════════

const PALETTE = ["#3b82f6","#10b981","#f59e0b","#ef4444","#8b5cf6",
                 "#ec4899","#06b6d4","#84cc16","#f43f5e","#a78bfa"];
const DAYS_ZH = ["周一","周二","周三","周四","周五","周六","周日"];
const EQ_ORDER = ["称量台","搅拌机","混合锅","成型台","整装区"];
const CLEAN_COL = "#94a3b8";

let _uid = 0;
const uid = () => `i${++_uid}`;

// ─── Default product types (型号) ────────────────────────────────
const DEFAULT_TYPES = [
  {
    id:"pt1", code:"A型", color:PALETTE[0],
    ops:[
      {id:"a1",name:"称量",    eq:"称量台",  dur:0.5, workers:1},
      {id:"a2",name:"预混",    eq:"搅拌机",  dur:1.0, workers:1},
      {id:"a3",name:"混合",    eq:"混合锅",  dur:3.0, workers:2, isMix:true},
      {id:"a4",name:"模具装配",eq:"成型台",  dur:1.0, workers:1},
      {id:"a5",name:"成型",    eq:"成型台",  dur:4.0, workers:2},
      {id:"a6",name:"整装",    eq:"整装区",  dur:1.0, workers:1},
    ],
    cleanAfterMix:1.5,
    mixToCastMax:4.0,
  },
  {
    id:"pt2", code:"B型", color:PALETTE[1],
    ops:[
      {id:"b1",name:"称量",    eq:"称量台",  dur:0.5, workers:1},
      {id:"b2",name:"预混",    eq:"搅拌机",  dur:1.5, workers:1},
      {id:"b3",name:"混合",    eq:"混合锅",  dur:4.0, workers:2, isMix:true},
      {id:"b4",name:"模具装配",eq:"成型台",  dur:1.0, workers:1},
      {id:"b5",name:"成型",    eq:"成型台",  dur:5.0, workers:2},
      {id:"b6",name:"整装",    eq:"整装区",  dur:1.0, workers:1},
    ],
    cleanAfterMix:1.5,
    mixToCastMax:4.0,
  },
  {
    id:"pt3", code:"C型", color:PALETTE[2],
    ops:[
      {id:"c1",name:"称量",    eq:"称量台",  dur:0.5, workers:1},
      {id:"c2",name:"预混",    eq:"搅拌机",  dur:1.0, workers:1},
      {id:"c3",name:"混合",    eq:"混合锅",  dur:2.5, workers:2, isMix:true},
      {id:"c4",name:"模具装配",eq:"成型台",  dur:0.5, workers:1},
      {id:"c5",name:"成型",    eq:"成型台",  dur:3.0, workers:2},
      {id:"c6",name:"整装",    eq:"整装区",  dur:0.5, workers:1},
    ],
    cleanAfterMix:1.0,
    mixToCastMax:3.0,
  },
];

// ─── Default weekly plan ─────────────────────────────────────────
const DEFAULT_PLAN = [
  {id:"t1", typeId:"pt1", batches:3, priority:1, note:""},
  {id:"t2", typeId:"pt2", batches:2, priority:2, note:""},
];

// ─── Default constraints ─────────────────────────────────────────
const DEFAULT_CST = {
  changeoverTime : 2.0,   // 换产清洗 (h)：不同型号换产必须清洗
  sameTypeBuf    : 0.5,   // 同型号两锅间缓冲 (h)
  agvTime        : 0.5,   // AGV运输 (h)：混合结束→成型区就位
  shiftStart     : 8,     // 早班开始 08:00
  shiftEnd       : 20,    // 班次结束 20:00（12h工作制）
  workDays       : 5,     // 排产天数
};

// ══════════════════════════════════════════════════════════════════
//  Scheduler Core
// ══════════════════════════════════════════════════════════════════

// t = 以"本周一 00:00"为原点的绝对小时数
function nextWorkStart(t, cst) {
  for (let i = 0; i < 500; i++) {
    if (t >= cst.workDays * 24) return Infinity;
    const day = Math.floor(t / 24), h = t % 24;
    if (h < cst.shiftStart) { t = day * 24 + cst.shiftStart; continue; }
    if (h >= cst.shiftEnd)  { t = (day + 1) * 24 + cst.shiftStart; continue; }
    return t;
  }
  return Infinity;
}

function findSlot(tl, minStart, dur, prevTypeId, newTypeId, cst) {
  const buf = prevTypeId
    ? (prevTypeId !== newTypeId ? cst.changeoverTime : cst.sameTypeBuf)
    : 0;

  let t = nextWorkStart(minStart + buf, cst);

  for (let iter = 0; iter < 50000; iter++) {
    if (t === Infinity) return Infinity;
    t = nextWorkStart(t, cst);
    if (t === Infinity) return Infinity;

    // Must fit within same shift
    const shiftEnd = Math.floor(t / 24) * 24 + cst.shiftEnd;
    if (t + dur > shiftEnd) { t = nextWorkStart(shiftEnd, cst); continue; }

    // Check no overlap with existing timeline blocks
    const clash = (tl || []).find(s => s.start < t + dur && s.end > t);
    if (!clash) return t;

    // Jump past clash + required buffer
    const rb = (clash.typeId !== newTypeId) ? cst.changeoverTime : cst.sameTypeBuf;
    t = nextWorkStart(clash.end + rb, cst);
  }
  return Infinity;
}

function runSchedule(plan, types, cst) {
  const tls  = {};   // eq → [{start,end,typeId}]
  const addTL = (eq, start, end, typeId) => {
    if (!tls[eq]) tls[eq] = [];
    tls[eq].push({ start, end, typeId });
    tls[eq].sort((a, b) => a.start - b.start);
  };
  const lastType = eq => (tls[eq] || []).slice(-1)[0]?.typeId ?? null;

  // Expand plan → sorted batch list
  const batches = [];
  let woCnt = 1;
  for (const task of [...plan].sort((a, b) => a.priority - b.priority)) {
    const pt = types.find(t => t.id === task.typeId);
    if (!pt) continue;
    for (let b = 0; b < task.batches; b++) {
      batches.push({ task, pt, batchNum: b + 1, wo: woCnt++ });
    }
  }

  const events = [];

  for (const batch of batches) {
    let prevEnd = 0, mixCleanEnd = -1;
    const mixIdx = batch.pt.ops.findIndex(o => o.isMix);

    for (let i = 0; i < batch.pt.ops.length; i++) {
      const op = batch.pt.ops[i];

      // Min start: after previous op + AGV if we're past the mix step
      let minS = prevEnd;
      if (mixCleanEnd >= 0 && i > mixIdx)
        minS = Math.max(minS, mixCleanEnd + cst.agvTime);

      const lt = lastType(op.eq);
      const start = findSlot(tls[op.eq], minS, op.dur, lt, batch.pt.id, cst);
      const end   = start + op.dur;

      events.push({
        wo: `WO-${String(batch.wo).padStart(3, "0")}`,
        batchLabel: `${batch.pt.code}-批${batch.batchNum}`,
        batchNum: batch.batchNum,
        ptId: batch.pt.id, ptCode: batch.pt.code, ptColor: batch.pt.color,
        opName: op.name, opIdx: i,
        eq: op.eq, start, end, dur: op.dur, workers: op.workers,
        isCleaning: false,
        note: batch.task.note,
      });
      addTL(op.eq, start, end, batch.pt.id);
      prevEnd = end;

      // After mix: insert cleaning block on same equipment
      if (op.isMix) {
        const cs = end, ce = end + batch.pt.cleanAfterMix;
        events.push({
          wo: `WO-${String(batch.wo).padStart(3, "0")}`,
          batchLabel: `${batch.pt.code}-批${batch.batchNum}`,
          batchNum: batch.batchNum,
          ptId: batch.pt.id, ptCode: batch.pt.code, ptColor: batch.pt.color,
          opName: "清桨", opIdx: i + 0.5,
          eq: op.eq, start: cs, end: ce, dur: batch.pt.cleanAfterMix, workers: 1,
          isCleaning: true, note: "",
        });
        addTL(op.eq, cs, ce, batch.pt.id);
        mixCleanEnd = ce;
        prevEnd = ce;
      }
    }
  }

  return events.sort((a, b) => a.start - b.start);
}

// ══════════════════════════════════════════════════════════════════
//  Display Helpers
// ══════════════════════════════════════════════════════════════════

function fmtTime(t) {
  if (t == null || t === Infinity) return "—";
  const day = Math.floor(t / 24);
  const h   = t % 24;
  const hh  = Math.floor(h), mm = Math.round((h % 1) * 60);
  const label = day < DAYS_ZH.length ? DAYS_ZH[day] : `第${day + 1}天`;
  return `${label} ${String(hh).padStart(2,"0")}:${String(mm).padStart(2,"0")}`;
}

function fmtDur(h) {
  const hrs = Math.floor(h), mins = Math.round((h % 1) * 60);
  return mins ? `${hrs}h${mins}m` : `${hrs}h`;
}

// ══════════════════════════════════════════════════════════════════
//  Design System
// ══════════════════════════════════════════════════════════════════

const C = {
  bg:"#f1f5f9", surface:"#ffffff", border:"#e2e8f0", border2:"#cbd5e1",
  t0:"#0f172a", t1:"#334155", t2:"#64748b", t3:"#94a3b8",
  accent:"#2563eb", accentBg:"#eff6ff", accentBdr:"#bfdbfe",
  dn:"#059669", dnBg:"#ecfdf5", dnBdr:"#a7f3d0",
  warn:"#d97706", warnBg:"#fffbeb",
  danger:"#dc2626", dangerBg:"#fef2f2",
  sh:"0 1px 3px rgba(0,0,0,.06),0 1px 2px rgba(0,0,0,.04)",
};

const Card = ({children, style={}}) => (
  <div style={{background:C.surface,borderRadius:10,border:`1px solid ${C.border}`,
    boxShadow:C.sh,...style}}>{children}</div>
);

const SecHead = ({color=C.t2,icon="",children,style={}}) => (
  <p style={{margin:"0 0 10px",fontSize:10,fontWeight:700,letterSpacing:"0.13em",
    textTransform:"uppercase",color,display:"flex",alignItems:"center",gap:5,...style}}>
    {icon&&<span>{icon}</span>}{children}
  </p>
);

const Badge = ({color,bg,children,style={}}) => (
  <span style={{display:"inline-flex",alignItems:"center",padding:"2px 8px",
    borderRadius:99,fontSize:11,fontWeight:600,whiteSpace:"nowrap",
    background:bg||color+"18",color,border:`1px solid ${color}33`,
    marginRight:3,...style}}>{children}</span>
);

const Btn = ({onClick,disabled,primary,children,style={}}) => (
  <button onClick={onClick} disabled={disabled}
    style={{padding:"6px 16px",borderRadius:7,border:`1px solid ${primary?C.accent:C.border2}`,
      cursor:disabled?"not-allowed":"pointer",fontSize:12,fontWeight:600,
      background:primary?`linear-gradient(135deg,${C.accent},#1d4ed8)`:C.surface,
      color:primary?"white":C.t1,boxShadow:primary?"0 1px 3px rgba(0,0,0,.15)":"none",
      opacity:disabled?0.5:1,...style}}>{children}</button>
);

const NumInput = ({value,onChange,min=0,max=99,step=0.5,unit="",style={}}) => (
  <div style={{display:"flex",alignItems:"center",gap:4}}>
    <input type="number" min={min} max={max} step={step} value={value}
      onChange={e=>onChange(+e.target.value)}
      style={{width:64,padding:"4px 7px",borderRadius:5,border:`1px solid ${C.border2}`,
        background:C.surface,color:C.t0,fontSize:12,textAlign:"center",
        fontFamily:"monospace",outline:"none",...style}}/>
    {unit&&<span style={{fontSize:11,color:C.t3}}>{unit}</span>}
  </div>
);

const Stepper = ({value,onChange,min=1,max=10,color=C.t0}) => (
  <div style={{display:"flex",alignItems:"center",gap:4}}>
    <button onClick={()=>onChange(Math.max(min,value-1))}
      style={{width:22,height:22,borderRadius:4,border:`1px solid ${C.border2}`,
        cursor:"pointer",background:C.surface,color:C.t2,fontSize:14,padding:0,
        display:"flex",alignItems:"center",justifyContent:"center"}}>−</button>
    <span style={{fontSize:14,fontWeight:700,color,fontFamily:"monospace",
      minWidth:26,textAlign:"center"}}>{value}</span>
    <button onClick={()=>onChange(Math.min(max,value+1))}
      style={{width:22,height:22,borderRadius:4,border:`1px solid ${C.border2}`,
        cursor:"pointer",background:C.surface,color:C.t2,fontSize:14,padding:0,
        display:"flex",alignItems:"center",justifyContent:"center"}}>＋</button>
  </div>
);

// ══════════════════════════════════════════════════════════════════
//  Gantt Chart (SVG, working-hours only on X-axis)
// ══════════════════════════════════════════════════════════════════

function GanttChart({events, cst}) {
  if (!events.length) return (
    <div style={{textAlign:"center",padding:60,color:C.t3}}>
      <div style={{fontSize:44,marginBottom:12}}>📊</div>
      <p style={{fontSize:14,color:C.t2}}>请先点击「生成排产」</p>
    </div>
  );

  const shiftLen = cst.shiftEnd - cst.shiftStart;
  const maxT = events.reduce((mx,e)=>Math.max(mx,e.end),0);
  const totalDays = Math.min(cst.workDays, Math.ceil(maxT/24)+1);

  // Convert absolute hour → compressed display X (skip non-working hours)
  const toX = t => {
    const day = Math.floor(t/24);
    const h   = t%24;
    const dh  = Math.max(0, Math.min(h, cst.shiftEnd) - cst.shiftStart);
    return day * shiftLen + dh;
  };

  const activeEqs = EQ_ORDER.filter(eq => events.some(e=>e.eq===eq));
  const PX=44, ROW=42, LBL=82, HDR=46, PAD=12;
  const W = LBL + totalDays*shiftLen*PX + PAD;
  const H = HDR + activeEqs.length*ROW + 4;

  return (
    <div style={{overflowX:"auto",borderRadius:8,border:`1px solid ${C.border}`}}>
      <svg width={W} height={H} style={{display:"block"}}>
        <rect x={0} y={0} width={W} height={H} fill="#f8fafc"/>

        {/* Day bands + headers */}
        {Array.from({length:totalDays},(_,d)=>(
          <g key={d}>
            <rect x={LBL+d*shiftLen*PX} y={0} width={shiftLen*PX} height={H}
              fill={d%2===0?"#f8fafc":"#f1f5f9"}/>
            <line x1={LBL+d*shiftLen*PX} y1={0} x2={LBL+d*shiftLen*PX} y2={H}
              stroke="#cbd5e1" strokeWidth={1.5}/>
            <text x={LBL+(d+0.5)*shiftLen*PX} y={15} textAnchor="middle"
              fontSize={11} fontWeight="700" fill={C.t1} fontFamily="sans-serif">
              {DAYS_ZH[d]||`D${d+1}`}
            </text>
          </g>
        ))}

        {/* Hour ticks */}
        {Array.from({length:totalDays},(_,d)=>
          Array.from({length:shiftLen+1},(_,h)=>(
            <g key={`${d}-${h}`}>
              <line x1={LBL+(d*shiftLen+h)*PX} y1={28} x2={LBL+(d*shiftLen+h)*PX} y2={H}
                stroke={h===0?"#94a3b8":"#e2e8f0"} strokeWidth={1}/>
              {h<shiftLen&&(
                <text x={LBL+(d*shiftLen+h)*PX+2} y={26}
                  fontSize={8} fill={C.t3} fontFamily="monospace">
                  {String(cst.shiftStart+h).padStart(2,"0")}
                </text>
              )}
            </g>
          ))
        )}

        {/* Header divider */}
        <line x1={0} y1={HDR} x2={W} y2={HDR} stroke="#cbd5e1" strokeWidth={1.5}/>

        {/* Equipment rows */}
        {activeEqs.map((eq,ri)=>{
          const y = HDR + ri*ROW;
          return (
            <g key={eq}>
              {ri>0&&<line x1={0} y1={y} x2={W} y2={y} stroke="#f1f5f9" strokeWidth={1}/>}
              <rect x={0} y={y} width={LBL} height={ROW} fill="#f8fafc"/>
              <line x1={LBL} y1={y} x2={LBL} y2={y+ROW} stroke="#e2e8f0" strokeWidth={1}/>
              <text x={LBL-8} y={y+ROW/2+4} textAnchor="end"
                fontSize={11} fontWeight="600" fill={C.t1} fontFamily="sans-serif">{eq}</text>

              {events.filter(e=>e.eq===eq).map((evt,ei)=>{
                const x1 = LBL + toX(evt.start)*PX;
                const x2 = LBL + toX(evt.end)*PX;
                const bw = Math.max(x2-x1-2, 2);
                const col = evt.isCleaning ? CLEAN_COL : evt.ptColor;
                const alpha = evt.isCleaning ? 0.35 : 0.88;
                return (
                  <g key={ei}>
                    <rect x={x1+1} y={y+5} width={bw} height={ROW-10}
                      fill={col} opacity={alpha} rx={3}/>
                    {bw>28&&(
                      <text x={x1+bw/2+1} y={y+ROW/2+2} textAnchor="middle"
                        fontSize={9} fontWeight="700" fontFamily="sans-serif"
                        fill={evt.isCleaning?C.t2:"white"}>
                        {evt.isCleaning?"🧹清桨":evt.opName}
                      </text>
                    )}
                    {bw>50&&!evt.isCleaning&&(
                      <text x={x1+bw/2+1} y={y+ROW/2+12} textAnchor="middle"
                        fontSize={8} fontFamily="sans-serif"
                        fill="rgba(255,255,255,0.85)">
                        {evt.batchLabel}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ══════════════════════════════════════════════════════════════════
//  Work Order Table (工单)
// ══════════════════════════════════════════════════════════════════

function WorkOrderTable({events}) {
  if (!events.length) return (
    <div style={{textAlign:"center",padding:60,color:C.t3}}>
      <p style={{fontSize:14,color:C.t2}}>请先生成排产方案</p>
    </div>
  );

  return (
    <div style={{overflowX:"auto",borderRadius:8,border:`1px solid ${C.border}`}}>
      <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
        <thead>
          <tr style={{background:"#f8fafc"}}>
            {["工单号","批次","工序","设备","计划开始","计划完成","工时","人员","备注"].map(h=>(
              <th key={h} style={{padding:"8px 10px",textAlign:"left",fontSize:10,fontWeight:700,
                textTransform:"uppercase",color:C.t3,borderBottom:`1px solid ${C.border}`,
                whiteSpace:"nowrap"}}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {events.map((e,i)=>{
            const isCl = e.isCleaning;
            return (
              <tr key={i} style={{background:isCl?"#f8fafc":i%2===0?C.surface:"#fafafa",
                borderBottom:`1px solid ${C.border}`}}>
                <td style={{padding:"7px 10px",fontFamily:"monospace",color:C.t3,fontSize:11}}>
                  {e.wo}
                </td>
                <td style={{padding:"7px 10px"}}>
                  {!isCl&&<Badge color={e.ptColor}>{e.batchLabel}</Badge>}
                  {isCl&&<span style={{fontSize:11,color:C.t3}}>{e.batchLabel}</span>}
                </td>
                <td style={{padding:"7px 10px"}}>
                  <span style={{fontWeight:isCl?400:600,color:isCl?C.t3:C.t0,
                    display:"flex",alignItems:"center",gap:4}}>
                    {isCl&&<span style={{fontSize:12}}>🧹</span>}
                    {e.opName}
                  </span>
                </td>
                <td style={{padding:"7px 10px",color:C.t1}}>{e.eq}</td>
                <td style={{padding:"7px 10px",fontFamily:"monospace",color:C.accent,fontSize:11}}>
                  {fmtTime(e.start)}
                </td>
                <td style={{padding:"7px 10px",fontFamily:"monospace",color:C.accent,fontSize:11}}>
                  {fmtTime(e.end)}
                </td>
                <td style={{padding:"7px 10px",fontFamily:"monospace",color:C.t1}}>
                  {fmtDur(e.dur)}
                </td>
                <td style={{padding:"7px 10px",color:C.t1}}>
                  {e.workers}人
                </td>
                <td style={{padding:"7px 10px",color:C.t3,fontSize:11}}>
                  {e.note||"—"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ══════════════════════════════════════════════════════════════════
//  App
// ══════════════════════════════════════════════════════════════════

export default function App() {
  const [types,  setTypes]  = useState(DEFAULT_TYPES);
  const [plan,   setPlan]   = useState(DEFAULT_PLAN);
  const [cst,    setCst]    = useState(DEFAULT_CST);
  const [events, setEvents] = useState([]);
  const [tab,    setTab]    = useState("plan");       // plan | types | cst | result
  const [view,   setView]   = useState("gantt");      // gantt | workorder
  const [openType, setOpenType] = useState({pt1:true});

  const typeMap = useMemo(()=>Object.fromEntries(types.map(t=>[t.id,t])),[types]);

  const generate = () => {
    const result = runSchedule(plan, types, cst);
    setEvents(result);
    setTab("result");
    setView("gantt");
  };

  // Stats
  const makespan   = useMemo(()=>events.reduce((mx,e)=>Math.max(mx,e.end),0),[events]);
  const batchCount = useMemo(()=>new Set(events.map(e=>e.wo)).size,[events]);
  const opCount    = useMemo(()=>events.filter(e=>!e.isCleaning).length,[events]);
  const eqUtil     = useMemo(()=>{
    if (!makespan) return {};
    return Object.fromEntries(EQ_ORDER.map(eq=>{
      const busy = events.filter(e=>e.eq===eq&&!e.isCleaning)
        .reduce((s,e)=>s+e.dur,0);
      return [eq, Math.round(busy/makespan*100)];
    }));
  },[events,makespan]);

  const planBatches  = plan.reduce((s,t)=>s+t.batches,0);
  const missedTypes  = plan.filter(t=>!typeMap[t.typeId]);

  // ── Mutations ──────────────────────────────────────────────────
  const addType = () => {
    const n = {
      id:uid(), code:`型号${types.length+1}`, color:PALETTE[types.length%PALETTE.length],
      ops:[
        {id:uid(),name:"称量",    eq:"称量台", dur:0.5,workers:1},
        {id:uid(),name:"预混",    eq:"搅拌机", dur:1.0,workers:1},
        {id:uid(),name:"混合",    eq:"混合锅", dur:3.0,workers:2,isMix:true},
        {id:uid(),name:"模具装配",eq:"成型台", dur:1.0,workers:1},
        {id:uid(),name:"成型",    eq:"成型台", dur:4.0,workers:2},
        {id:uid(),name:"整装",    eq:"整装区", dur:1.0,workers:1},
      ],
      cleanAfterMix:1.5, mixToCastMax:4.0,
    };
    setTypes(p=>[...p,n]);
    setOpenType(p=>({...p,[n.id]:true}));
    setEvents([]);
  };

  const delType  = id => { setTypes(p=>p.filter(t=>t.id!==id)); setEvents([]); };
  const updType  = (id,k,v) => { setTypes(p=>p.map(t=>t.id===id?{...t,[k]:v}:t)); setEvents([]); };
  const updOp    = (tid,oid,k,v) => {
    setTypes(p=>p.map(t=>t.id!==tid?t:{...t,ops:t.ops.map(o=>o.id!==oid?o:{...o,[k]:v})}));
    setEvents([]);
  };

  const addTask  = () => {
    if (!types.length) return;
    const usedIds = plan.map(p=>p.typeId);
    const avail   = types.find(t=>!usedIds.includes(t.id)) || types[0];
    setPlan(p=>[...p,{id:uid(),typeId:avail.id,batches:1,priority:p.length+1,note:""}]);
    setEvents([]);
  };
  const delTask  = id => { setPlan(p=>p.filter(t=>t.id!==id)); setEvents([]); };
  const updTask  = (id,k,v) => { setPlan(p=>p.map(t=>t.id===id?{...t,[k]:v}:t)); setEvents([]); };
  const updCst   = (k,v) => { setCst(p=>({...p,[k]:v})); setEvents([]); };

  // ─── Render ───────────────────────────────────────────────────
  return (
    <div style={{background:C.bg,minHeight:"100vh",color:C.t0,
      fontFamily:"'Segoe UI',system-ui,sans-serif"}}>

      {/* ── Top bar ── */}
      <div style={{background:C.surface,borderBottom:`1px solid ${C.border}`,
        boxShadow:"0 1px 3px rgba(0,0,0,.05)",position:"sticky",top:0,zIndex:10}}>
        <div style={{maxWidth:1080,margin:"0 auto",padding:"0 16px",
          display:"flex",justifyContent:"space-between",alignItems:"center",height:52}}>

          <div style={{display:"flex",alignItems:"center",gap:10}}>
            <div style={{display:"flex",flexDirection:"column",gap:2}}>
              <div style={{width:20,height:3,borderRadius:2,background:C.accent}}/>
              <div style={{width:14,height:3,borderRadius:2,background:C.dn}}/>
              <div style={{width:17,height:3,borderRadius:2,background:C.warn}}/>
            </div>
            <div>
              <div style={{fontSize:9,fontWeight:700,letterSpacing:"0.14em",
                color:C.t3,textTransform:"uppercase",lineHeight:1}}>
                Production Planning · 一号线
              </div>
              <div style={{fontSize:16,fontWeight:800,color:C.t0,lineHeight:1.35,
                letterSpacing:"-0.02em"}}>
                日 / 周排产系统
              </div>
            </div>
          </div>

          <div style={{display:"flex",alignItems:"center",gap:8}}>
            <div style={{fontSize:11,color:C.t3}}>
              {planBatches} 批 · {types.length} 型号 · {cst.workDays}天计划
            </div>
            <Btn primary onClick={generate}>▶ 生成排产</Btn>
          </div>
        </div>
      </div>

      <div style={{maxWidth:1080,margin:"0 auto",padding:"14px 16px"}}>

        {/* ── Tabs ── */}
        <div style={{display:"flex",gap:4,marginBottom:14,flexWrap:"wrap"}}>
          {[
            ["plan",   "📅 本周计划"],
            ["types",  "🧪 型号配置"],
            ["cst",    "⚙ 约束参数"],
            ["result", "📊 排产结果"],
          ].map(([id,lbl])=>(
            <button key={id} onClick={()=>setTab(id)}
              style={{padding:"6px 14px",borderRadius:7,
                border:`1px solid ${tab===id?C.accent:C.border}`,cursor:"pointer",
                fontSize:12,fontWeight:600,
                background:tab===id?C.accentBg:C.surface,
                color:tab===id?C.accent:C.t2}}>
              {lbl}
              {id==="result"&&events.length>0&&(
                <span style={{marginLeft:5,padding:"1px 6px",borderRadius:99,
                  background:C.accent,color:"white",fontSize:10}}>
                  {batchCount}批
                </span>
              )}
            </button>
          ))}
        </div>

        {/* ══════ 本周计划 ══════ */}
        {tab==="plan"&&(
          <div style={{display:"grid",gridTemplateColumns:"1fr 280px",gap:12}}>
            <Card style={{padding:16}}>
              <div style={{display:"flex",justifyContent:"space-between",
                alignItems:"center",marginBottom:14}}>
                <SecHead icon="📅">本周生产计划</SecHead>
                <Btn onClick={addTask}>＋ 新增任务</Btn>
              </div>

              {plan.length===0&&(
                <div style={{textAlign:"center",padding:32,color:C.t3,
                  background:"#f8fafc",borderRadius:8,border:`1px dashed ${C.border}`}}>
                  暂无任务，点击「新增任务」添加
                </div>
              )}

              {plan.map((task,idx)=>{
                const pt = typeMap[task.typeId];
                return (
                  <div key={task.id} style={{marginBottom:10,padding:"12px 14px",
                    borderRadius:9,border:`1px solid ${pt?pt.color+"44":C.border}`,
                    background:pt?pt.color+"08":C.surface}}>
                    <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>

                      {/* Priority */}
                      <div style={{display:"flex",alignItems:"center",gap:4}}>
                        <span style={{fontSize:11,color:C.t3}}>优先级</span>
                        <Stepper value={task.priority}
                          onChange={v=>updTask(task.id,"priority",v)}
                          min={1} max={10} color={C.accent}/>
                      </div>

                      {/* Product type */}
                      <div style={{display:"flex",alignItems:"center",gap:6}}>
                        <span style={{fontSize:11,color:C.t3}}>型号</span>
                        <select value={task.typeId}
                          onChange={e=>updTask(task.id,"typeId",e.target.value)}
                          style={{padding:"4px 8px",borderRadius:6,
                            border:`1px solid ${C.border2}`,
                            background:C.surface,color:C.t0,fontSize:12,outline:"none"}}>
                          {types.map(t=>(
                            <option key={t.id} value={t.id}>{t.code}</option>
                          ))}
                        </select>
                        {pt&&<div style={{width:10,height:10,borderRadius:2,
                          background:pt.color,flexShrink:0}}/>}
                      </div>

                      {/* Batch count */}
                      <div style={{display:"flex",alignItems:"center",gap:6}}>
                        <span style={{fontSize:11,color:C.t3}}>批次</span>
                        <Stepper value={task.batches}
                          onChange={v=>updTask(task.id,"batches",v)}
                          min={1} max={20} color={pt?.color||C.t0}/>
                        <span style={{fontSize:11,color:C.t3}}>锅</span>
                      </div>

                      {/* Note */}
                      <input value={task.note} placeholder="备注（可选）"
                        onChange={e=>updTask(task.id,"note",e.target.value)}
                        style={{flex:1,minWidth:80,padding:"4px 8px",borderRadius:5,
                          border:`1px solid ${C.border}`,background:C.surface,
                          color:C.t1,fontSize:11,outline:"none"}}/>

                      {/* Delete */}
                      <button onClick={()=>delTask(task.id)}
                        style={{padding:"3px 8px",borderRadius:4,
                          border:"1px solid #fecaca",cursor:"pointer",
                          background:"#fef2f2",color:C.danger,fontSize:11}}>✕</button>
                    </div>

                    {/* Process summary */}
                    {pt&&(
                      <div style={{marginTop:8,display:"flex",gap:4,flexWrap:"wrap"}}>
                        {pt.ops.map(op=>(
                          <span key={op.id} style={{fontSize:10,padding:"2px 7px",
                            borderRadius:4,background:pt.color+"15",color:pt.color,
                            border:`1px solid ${pt.color}33`}}>
                            {op.name} {fmtDur(op.dur)}
                          </span>
                        ))}
                        <span style={{fontSize:10,padding:"2px 7px",borderRadius:4,
                          background:CLEAN_COL+"22",color:C.t2,
                          border:`1px solid ${CLEAN_COL}44`}}>
                          清桨 {fmtDur(pt.cleanAfterMix)}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </Card>

            {/* Right: plan summary */}
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              <Card style={{padding:14}}>
                <SecHead icon="📋">计划汇总</SecHead>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:7,marginBottom:10}}>
                  {[
                    ["型号数", types.length+"种", C.accent],
                    ["总批次", planBatches+"锅",  C.dn],
                    ["排产天", cst.workDays+"天",  C.warn],
                    ["班次时", `${cst.shiftStart}:00-${cst.shiftEnd}:00`, C.t1],
                  ].map(([k,v,c])=>(
                    <div key={k} style={{padding:"8px 10px",background:"#f8fafc",
                      borderRadius:6,border:`1px solid ${C.border}`}}>
                      <div style={{fontSize:10,color:C.t3,marginBottom:2}}>{k}</div>
                      <div style={{fontSize:14,fontWeight:700,color:c,fontFamily:"monospace"}}>{v}</div>
                    </div>
                  ))}
                </div>
                {plan.map(task=>{
                  const pt = typeMap[task.typeId];
                  if (!pt) return null;
                  return (
                    <div key={task.id} style={{display:"flex",justifyContent:"space-between",
                      alignItems:"center",padding:"5px 0",
                      borderBottom:`1px solid ${C.border}`}}>
                      <div style={{display:"flex",alignItems:"center",gap:6}}>
                        <div style={{width:8,height:8,borderRadius:2,background:pt.color}}/>
                        <span style={{fontSize:12,color:C.t1}}>{pt.code}</span>
                        <span style={{fontSize:11,color:C.t3}}>优先级{task.priority}</span>
                      </div>
                      <Badge color={pt.color}>{task.batches} 批</Badge>
                    </div>
                  );
                })}
              </Card>

              <Card style={{padding:14,border:`1px solid #fde68a`,background:C.warnBg}}>
                <SecHead color={C.warn} icon="💡">操作提示</SecHead>
                <div style={{fontSize:12,color:C.t1,lineHeight:1.7}}>
                  <div>① 调整优先级 → 高优先先排</div>
                  <div>② 在「型号配置」修改工艺参数</div>
                  <div>③ 在「约束参数」设置换产时间</div>
                  <div>④ 点击顶部「生成排产」出结果</div>
                </div>
              </Card>
            </div>
          </div>
        )}

        {/* ══════ 型号配置 ══════ */}
        {tab==="types"&&(
          <div>
            <div style={{display:"flex",justifyContent:"space-between",
              alignItems:"center",marginBottom:12}}>
              <div style={{fontSize:13,color:C.t2}}>
                配置各产品型号的工艺参数，排产时系统自动按此计算工时
              </div>
              <Btn onClick={addType}>＋ 新增型号</Btn>
            </div>

            {types.map(pt=>(
              <Card key={pt.id} style={{marginBottom:12,overflow:"hidden"}}>
                {/* Type header */}
                <div style={{display:"flex",alignItems:"center",gap:10,padding:"11px 14px",
                  borderBottom:`1px solid ${C.border}`,background:pt.color+"08",
                  cursor:"pointer"}}
                  onClick={()=>setOpenType(p=>({...p,[pt.id]:!p[pt.id]}))}>
                  <div style={{width:12,height:12,borderRadius:3,background:pt.color,flexShrink:0}}/>
                  <input value={pt.code} onClick={e=>e.stopPropagation()}
                    onChange={e=>updType(pt.id,"code",e.target.value)}
                    style={{fontSize:14,fontWeight:700,color:pt.color,background:"transparent",
                      border:"none",outline:"none",width:80}}/>
                  <span style={{fontSize:11,color:C.t3}}>
                    {pt.ops.length} 道工序 · 混合后清桨 {fmtDur(pt.cleanAfterMix)} · 时效 {fmtDur(pt.mixToCastMax)}
                  </span>

                  {/* Clean after mix & time limit */}
                  <div style={{marginLeft:"auto",display:"flex",gap:12,alignItems:"center"}}
                    onClick={e=>e.stopPropagation()}>
                    <div style={{display:"flex",alignItems:"center",gap:5}}>
                      <span style={{fontSize:11,color:C.t3}}>清桨</span>
                      <NumInput value={pt.cleanAfterMix} step={0.5} unit="h"
                        onChange={v=>updType(pt.id,"cleanAfterMix",v)}/>
                    </div>
                    <div style={{display:"flex",alignItems:"center",gap:5}}>
                      <span style={{fontSize:11,color:C.t3}}>时效</span>
                      <NumInput value={pt.mixToCastMax} step={0.5} unit="h"
                        onChange={v=>updType(pt.id,"mixToCastMax",v)}/>
                    </div>
                    <span style={{color:C.t3,fontSize:12}}>
                      {openType[pt.id]===false?"▼":"▲"}
                    </span>
                    <button onClick={e=>{e.stopPropagation();delType(pt.id);}}
                      style={{padding:"2px 8px",borderRadius:4,border:"1px solid #fecaca",
                        cursor:"pointer",background:"#fef2f2",color:C.danger,fontSize:11}}>✕</button>
                  </div>
                </div>

                {/* Operations table */}
                {openType[pt.id]!==false&&(
                  <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",minWidth:500}}>
                      <thead>
                        <tr style={{background:"#f8fafc"}}>
                          {["#","工序名","设备","工时 (h)","人员","含混合"].map((h,i)=>(
                            <th key={i} style={{padding:"7px 10px",fontSize:10,fontWeight:700,
                              textTransform:"uppercase",color:C.t3,textAlign:"left",
                              borderBottom:`1px solid ${C.border}`,whiteSpace:"nowrap"}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {pt.ops.map((op,i)=>(
                          <tr key={op.id} style={{background:i%2===0?C.surface:"#f8fafc",
                            borderBottom:`1px solid ${C.border}`}}>
                            <td style={{padding:"7px 10px",fontSize:11,color:C.t3,
                              fontFamily:"monospace"}}>{i+1}</td>
                            <td style={{padding:"7px 10px"}}>
                              <input value={op.name} onChange={e=>updOp(pt.id,op.id,"name",e.target.value)}
                                style={{width:80,padding:"3px 7px",borderRadius:5,
                                  border:`1px solid ${C.border}`,background:C.surface,
                                  color:C.t0,fontSize:12,outline:"none"}}/>
                            </td>
                            <td style={{padding:"7px 10px"}}>
                              <select value={op.eq} onChange={e=>updOp(pt.id,op.id,"eq",e.target.value)}
                                style={{padding:"3px 7px",borderRadius:5,border:`1px solid ${C.border}`,
                                  background:C.surface,color:C.t0,fontSize:12,outline:"none"}}>
                                {EQ_ORDER.map(eq=><option key={eq} value={eq}>{eq}</option>)}
                              </select>
                            </td>
                            <td style={{padding:"7px 10px"}}>
                              <NumInput value={op.dur} step={0.5}
                                onChange={v=>updOp(pt.id,op.id,"dur",Math.max(0.5,v))}/>
                            </td>
                            <td style={{padding:"7px 10px"}}>
                              <Stepper value={op.workers}
                                onChange={v=>updOp(pt.id,op.id,"workers",v)}
                                min={1} max={8} color={C.t1}/>
                            </td>
                            <td style={{padding:"7px 10px",textAlign:"center"}}>
                              <input type="checkbox" checked={!!op.isMix}
                                onChange={e=>updOp(pt.id,op.id,"isMix",e.target.checked||undefined)}
                                style={{width:14,height:14,accentColor:pt.color,cursor:"pointer"}}/>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            ))}
          </div>
        )}

        {/* ══════ 约束参数 ══════ */}
        {tab==="cst"&&(
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12}}>
            <Card style={{padding:16}}>
              <SecHead icon="⏱">换产 & 缓冲约束</SecHead>

              {[
                ["changeoverTime", "换产清洗时间", "不同型号换产时设备清洗工时", 0.5, 8, 0.5, "h"],
                ["sameTypeBuf",    "同型号两锅缓冲", "同一型号连续两锅之间的最小间隔", 0, 4, 0.5, "h"],
                ["agvTime",        "AGV运输时间", "混合结束→成型区就位所需时间", 0, 4, 0.5, "h"],
              ].map(([key,label,desc,min,max,step,unit])=>(
                <div key={key} style={{marginBottom:14,padding:"11px 14px",borderRadius:8,
                  border:`1px solid ${C.border}`,background:"#f8fafc"}}>
                  <div style={{display:"flex",justifyContent:"space-between",
                    alignItems:"center",marginBottom:4}}>
                    <span style={{fontSize:13,fontWeight:600,color:C.t0}}>{label}</span>
                    <NumInput value={cst[key]} min={min} max={max} step={step} unit={unit}
                      onChange={v=>updCst(key,Math.max(min,v))}/>
                  </div>
                  <div style={{fontSize:11,color:C.t3}}>{desc}</div>
                </div>
              ))}
            </Card>

            <Card style={{padding:16}}>
              <SecHead icon="🕐">班次 & 计划参数</SecHead>

              {[
                ["shiftStart", "班次开始时间", "每天排产开始的小时数（24小时制）", 0, 23, 1, "时"],
                ["shiftEnd",   "班次结束时间", "每天排产结束的小时数（24小时制）", 1, 24, 1, "时"],
                ["workDays",   "排产天数",     "本次排产周期覆盖的工作日数量",      1, 14, 1, "天"],
              ].map(([key,label,desc,min,max,step,unit])=>(
                <div key={key} style={{marginBottom:14,padding:"11px 14px",borderRadius:8,
                  border:`1px solid ${C.border}`,background:"#f8fafc"}}>
                  <div style={{display:"flex",justifyContent:"space-between",
                    alignItems:"center",marginBottom:4}}>
                    <span style={{fontSize:13,fontWeight:600,color:C.t0}}>{label}</span>
                    <NumInput value={cst[key]} min={min} max={max} step={step} unit={unit}
                      onChange={v=>updCst(key,Math.max(min,v))}/>
                  </div>
                  <div style={{fontSize:11,color:C.t3}}>{desc}</div>
                </div>
              ))}

              <div style={{marginTop:4,padding:"10px 14px",borderRadius:8,
                background:C.accentBg,border:`1px solid ${C.accentBdr}`}}>
                <SecHead color={C.accent} icon="📌" style={{margin:"0 0 6px"}}>
                  当前有效配置
                </SecHead>
                <div style={{fontSize:12,color:C.accent,lineHeight:1.8}}>
                  <div>每日工作时间：{cst.shiftEnd-cst.shiftStart} 小时</div>
                  <div>班次：{String(cst.shiftStart).padStart(2,"0")}:00 — {String(cst.shiftEnd).padStart(2,"0")}:00</div>
                  <div>换产清洗：{cst.changeoverTime}h · 同型缓冲：{cst.sameTypeBuf}h</div>
                  <div>AGV运输：{cst.agvTime}h</div>
                </div>
              </div>
            </Card>

            {/* Changeover note */}
            <Card style={{padding:14,gridColumn:"1/-1",
              border:`1px solid #fde68a`,background:C.warnBg}}>
              <SecHead color={C.warn} icon="⚠️">约束说明</SecHead>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:10,fontSize:12,color:C.t1}}>
                <div style={{padding:"8px 12px",background:C.surface,borderRadius:6,
                  borderLeft:"3px solid "+C.warn}}>
                  <strong style={{color:C.warn}}>换产清洗</strong><br/>
                  同一设备（混合锅）切换不同型号时，必须清洗。系统自动插入换产等待时间，清洗期间该设备不可用。
                </div>
                <div style={{padding:"8px 12px",background:C.surface,borderRadius:6,
                  borderLeft:"3px solid "+C.accent}}>
                  <strong style={{color:C.accent}}>AGV运输</strong><br/>
                  混合（含清桨）完成后，物料需 AGV 运送到成型区。成型工序的最早开始时间 = 混合完成 + 清桨 + AGV时间。
                </div>
                <div style={{padding:"8px 12px",background:C.surface,borderRadius:6,
                  borderLeft:"3px solid "+C.dn}}>
                  <strong style={{color:C.dn}}>班次边界</strong><br/>
                  每道工序不跨班次执行。若当前班次剩余时间不足，自动顺延到下一天班次开始。
                </div>
              </div>
            </Card>
          </div>
        )}

        {/* ══════ 排产结果 ══════ */}
        {tab==="result"&&(
          <div>
            {events.length===0?(
              <Card style={{padding:60,textAlign:"center"}}>
                <div style={{fontSize:44,marginBottom:12}}>📋</div>
                <p style={{fontSize:14,color:C.t2,marginBottom:16}}>
                  尚未生成排产方案，请点击顶部「生成排产」按钮
                </p>
                <Btn primary onClick={generate}>▶ 立即生成排产</Btn>
              </Card>
            ):(
              <>
                {/* ── KPI cards ── */}
                <div style={{display:"grid",gridTemplateColumns:"repeat(5,1fr)",
                  gap:10,marginBottom:12}}>
                  {[
                    {l:"完工时间",v:fmtTime(makespan),    c:C.danger, s:"预计"},
                    {l:"批次总数",v:batchCount+"批",       c:C.accent, s:"已排"},
                    {l:"工序总数",v:opCount+"道",           c:C.dn,     s:"含清桨"},
                    {l:"班次工时",v:(cst.shiftEnd-cst.shiftStart)+"h/天",c:C.warn,s:"每日"},
                    {l:"换产时间",v:cst.changeoverTime+"h",c:C.t1,     s:"每次换型"},
                  ].map(({l,v,c,s})=>(
                    <Card key={l} style={{padding:12,borderTop:`3px solid ${c}`}}>
                      <div style={{fontSize:10,color:C.t3,marginBottom:3}}>{l}</div>
                      <div style={{fontSize:18,fontWeight:800,color:c,
                        fontFamily:"monospace",letterSpacing:"-0.03em"}}>{v}</div>
                      <div style={{fontSize:10,color:C.t3,marginTop:3}}>{s}</div>
                    </Card>
                  ))}
                </div>

                {/* ── Equipment utilization ── */}
                <Card style={{padding:14,marginBottom:12}}>
                  <SecHead icon="🔧">设备利用率</SecHead>
                  <div style={{display:"flex",gap:20,flexWrap:"wrap"}}>
                    {EQ_ORDER.filter(eq=>events.some(e=>e.eq===eq)).map(eq=>(
                      <div key={eq} style={{flex:1,minWidth:120}}>
                        <div style={{display:"flex",justifyContent:"space-between",
                          marginBottom:4,fontSize:11}}>
                          <span style={{color:C.t1,fontWeight:600}}>{eq}</span>
                          <span style={{color:C.accent,fontFamily:"monospace",fontWeight:700}}>
                            {eqUtil[eq]||0}%
                          </span>
                        </div>
                        <div style={{background:C.border,borderRadius:3,height:5,overflow:"hidden"}}>
                          <div style={{width:`${eqUtil[eq]||0}%`,height:"100%",
                            background:C.accent,borderRadius:3}}/>
                        </div>
                      </div>
                    ))}
                  </div>
                </Card>

                {/* ── View toggle ── */}
                <div style={{display:"flex",gap:6,marginBottom:12}}>
                  {[["gantt","▦ 甘特图"],["workorder","📋 工单"]].map(([id,lbl])=>(
                    <button key={id} onClick={()=>setView(id)}
                      style={{padding:"6px 14px",borderRadius:7,
                        border:`1px solid ${view===id?C.accent:C.border}`,
                        cursor:"pointer",fontSize:12,fontWeight:600,
                        background:view===id?C.accentBg:C.surface,
                        color:view===id?C.accent:C.t2}}>{lbl}</button>
                  ))}
                  <div style={{flex:1}}/>
                  <div style={{display:"flex",gap:6,flexWrap:"wrap",alignItems:"center"}}>
                    {[...new Set(events.map(e=>e.ptCode))].map(code=>{
                      const ev = events.find(e=>e.ptCode===code);
                      const cnt = new Set(events.filter(e=>e.ptCode===code&&!e.isCleaning)
                        .map(e=>e.batchLabel)).size;
                      return ev&&(
                        <Badge key={code} color={ev.ptColor}>{code} × {cnt}批</Badge>
                      );
                    })}
                    <Badge color={CLEAN_COL} bg={CLEAN_COL+"15"}>🧹 清桨</Badge>
                  </div>
                </div>

                {/* ── Views ── */}
                <Card style={{padding:16}}>
                  {view==="gantt"&&<GanttChart events={events} cst={cst}/>}
                  {view==="workorder"&&<WorkOrderTable events={events}/>}
                </Card>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
