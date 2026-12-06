import {useEffect,useRef,useState} from "react";
import {Button} from "../ui/primitives";
import {Markdown} from "../ui/Markdown";
import {ApiError,type OperationalApi} from "./api";
import {SharedDraftClient,type SharedSnapshot,type SharedView} from "./realtime-client";
const labels:Record<SharedView["status"],string>={saved:"DB 저장 확인",pending:"저장 대기",saving:"저장·권한 확인 중",offline:"오프라인 · 본문 숨김",reconnecting:"재연결·권한 확인 중 · 본문 숨김",error:"저장 실패 · 본문 숨김",revoked:"현재 접근 불가 · 본문 제거",closed:"연결 종료"};
export function SharedDraftPanel({api,pageId,baseVersion,onError,onProposed}:{api:OperationalApi;pageId:string;baseVersion:number;onError:(error:unknown)=>void;onProposed:()=>Promise<void>}) {
  const [rooms,setRooms]=useState<{id:string;committedRevision:number;baseVersion:number}[]>([]);
  const [view,setView]=useState<SharedView|null>(null);
  const [roomId,setRoomId]=useState("");
  const [reason,setReason]=useState("");
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const model=useRef<SharedDraftClient|null>(null);
  const alive=useRef(true),operation=useRef(0),composition=useRef(false);
  const [composed,setComposed]=useState("");
  const fail=(e:unknown)=>{if(!alive.current)return;setError(e instanceof Error?e.message:"요청 실패");if(e instanceof ApiError&&[401,403,404].includes(e.status))onError(e);};
  useEffect(()=>{
    alive.current=true;let active=true;
    void api.get<{items:typeof rooms}>(`/workflows/pages/${encodeURIComponent(pageId)}/shared-rooms`).then(r=>{if(active)setRooms(r.items);}).catch(e=>{if(active)fail(e);});
    const offline=()=>model.current?.setOnline(false),online=()=>{model.current?.setOnline(true);void model.current?.sync();};
    const before=(event:BeforeUnloadEvent)=>{if(model.current&&["pending","saving","error","offline","reconnecting"].includes(model.current.view.status)){event.preventDefault();}};
    window.addEventListener("offline",offline);window.addEventListener("online",online);window.addEventListener("beforeunload",before);
    return ()=>{active=false;alive.current=false;operation.current++;model.current?.dispose();model.current=null;window.removeEventListener("offline",offline);window.removeEventListener("online",online);window.removeEventListener("beforeunload",before);};
  // The owner keys this component by authenticated principal, space and document.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[api,pageId]);
  const join=async(id:string)=>{
    const token=++operation.current;
    model.current?.dispose();model.current=null;setView(null);setRoomId("");setBusy(true);setError("");
    try {
      const initial=await api.post<SharedSnapshot&{clientId:string}>(`/workflows/shared-rooms/${encodeURIComponent(id)}/join`,{});
      if(!alive.current||token!==operation.current)return;
      const client=new SharedDraftClient(api,id,initial,(next,e)=>{
        if (!alive.current || token !== operation.current) return;
        setView(next);
        if (next.status === "revoked") {
          composition.current = false;
          setComposed("");
          setReason("");
          fail(e);
        }
      });
      model.current=client;setRoomId(id);setView(client.view);
      if(!navigator.onLine)client.setOnline(false);
      client.start();
    }catch(e){fail(e);}finally{if(alive.current&&token===operation.current)setBusy(false);}
  };
  const visible=!!view && ["saved","pending","saving"].includes(view.status);
  return <section aria-label="공동 초안" className="shared-draft-panel">
    <h3>공동 초안</h3>
    <p>팀에서 작성 권한과 모든 원본 열람 권한이 있는 사람이 참여할 수 있습니다.</p>
    <div className="workflow-actions">
      <Button disabled={busy} onClick={()=>{setBusy(true);void api.post<{id:string}>("/workflows/shared-rooms",{pageId,baseVersion}).then(async r=>{if(!alive.current)return;setRooms(previous=>[{id:r.id,committedRevision:1,baseVersion},...previous]);await join(r.id);}).catch(fail).finally(()=>{if(alive.current)setBusy(false);});}}>공동 초안 만들기</Button>
      <Button disabled={busy} onClick={()=>{setBusy(true);void api.get<{items:typeof rooms}>(`/workflows/pages/${encodeURIComponent(pageId)}/shared-rooms`).then(r=>{if(alive.current)setRooms(r.items);}).catch(fail).finally(()=>{if(alive.current)setBusy(false);});}}>목록 새로고침</Button>
    </div>
    {rooms.length>0&&<label>참여할 공동 초안<select aria-label="참여할 공동 초안" value={roomId} disabled={busy} onChange={e=>{if(e.target.value)void join(e.target.value);}}><option value="">초안 선택</option>{rooms.map((r,i)=><option key={r.id} value={r.id}>공동 초안 {rooms.length-i} · 기준 v{r.baseVersion} · 저장 r{r.committedRevision}</option>)}</select></label>}
    {view&&<>
      <p role="status" aria-label="공동 초안 저장 상태">{labels[view.status]} · r{view.revision} · 마지막 확인 <time dateTime={view.checkedAt}>{new Date(view.checkedAt).toLocaleTimeString()}</time></p>
      {visible&&<p aria-label="공동 초안 참여자">접속 참여자: {[...new Set(view.presence.map(p=>p.principalId))].join(", ")||"확인 중"}</p>}
      <p>저장 확인 전 탭을 닫으면 미전송 변경이 사라집니다.</p>
      {view.error&&<p role="alert">{view.error}</p>}
      {visible&&<>
        <label>공동 초안 Markdown 본문<textarea aria-label="공동 초안 Markdown 본문" rows={12} maxLength={100000} value={composition.current?composed:view.content} onCompositionStart={e=>{composition.current=true;setComposed(e.currentTarget.value);model.current?.composition(true);}} onCompositionEnd={e=>{composition.current=false;model.current?.edit(e.currentTarget.value);model.current?.composition(false);}} onChange={e=>{if(composition.current)setComposed(e.target.value);else model.current?.edit(e.target.value);}} onBlur={()=>{void model.current?.sync();}}/></label>
        <details><summary>공동 초안 미리보기</summary><Markdown text={view.content}/></details>
        <label>공동 변경 제안 이유<input value={reason} maxLength={2000} onChange={e=>setReason(e.target.value)}/></label>
        <Button disabled={busy||composition.current||view.status!=="saved"||!reason.trim()} onClick={()=>{
          const client=model.current;if(!client)return;setBusy(true);setError("");
          void api.post(`/workflows/shared-rooms/${encodeURIComponent(roomId)}/submit`,{expectedRevision:client.view.revision,reason:reason.trim()}).then(async()=>{if(!alive.current)return;setNotice("변경안을 제출했습니다. 공동 작성자는 독립 승인에 참여할 수 없습니다. 발행은 별도 검토 절차입니다.");await onProposed();}).catch(fail).finally(()=>{if(alive.current)setBusy(false);});
        }}>공동 변경 제안</Button>
      </>}
      <Button disabled={busy} onClick={()=>{operation.current++;model.current?.dispose();model.current=null;setView(null);setRoomId("");}}>공동 초안 나가기</Button>
    </>}
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  </section>;
}
