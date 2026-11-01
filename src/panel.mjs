import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { listProjectFiles, recordSentFile } from './catalog.mjs';

const PHASE = {received:'Recebido pelo bot',sent:'Enviado; aguardando sinal do agente',processing:'Agente processando',blocked:'Aguardando sua intervenção',completed:'Concluído',failed:'Falha de envio',closed:'Terminal fechado',replaced:'Conversa do terminal alterada',idle:'Ocioso',unknown:'Sem sinal de atividade'};
const token = () => randomUUID().replaceAll('-', '').slice(0, 12);
const plain = value => String(value || '').replace(/\s+/g, ' ').trim();
const pathKey = value => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);

export function createPanel({ home, api, getChatId, getActive, refreshLive, getProjects, showSessions, stopAgent, sendFile, getTracker, getStates = () => [], now = Date.now }) {
  const statePath = join(home, '.claude/telegram-panel.json');
  const projects = new Map(), fileMenus = new Map(), uploading = new Set();
  let selected = null;
  try {
    const saved = JSON.parse(readFileSync(statePath, 'utf8'));
    if (String(saved.chatId) === String(getChatId()) && /^[a-f0-9]{8}$/.test(saved.selected?.key || '')) selected = saved.selected;
  } catch {}
  const authorized = chat => String(chat?.id) === String(getChatId());
  const liveTarget = key => {
    const value = getActive()[key];
    if (!value) throw new Error('Esse agente não está mais ativo. Abra Agentes para escolher outro.');
    return {key, ...value};
  };
  const selectedTarget = () => {
    if (!selected) return null;
    const current = getActive()[selected.key];
    if (!current || current.surface !== selected.surface || current.agent !== selected.agent || selected.sessionId && current.sessionId && selected.sessionId !== current.sessionId) {
      return {staleSelection:true, missing:selected.label, ...selected};
    }
    return {key:selected.key, ...current};
  };
  const destination = () => {
    const target = selectedTarget();
    if (!target) return 'Destino: escolha um agente em Agentes.';
    if (target.staleSelection) return `Destino anterior fechado: ${plain(target.alias || target.label)}. Toque em Trocar agente.`;
    return `Destino: ${plain(target.alias || target.label)} · ${target.agent} [s:${target.key}]`;
  };
  const keyboard = () => ({is_persistent:true,resize_keyboard:true,one_time_keyboard:false,
    input_field_placeholder:(selectedTarget()?.staleSelection ? 'Escolha outro agente' : selected ? `Mensagem para ${selected.alias || selected.label}` : 'Escolha um agente para conversar').slice(0,64),
    keyboard:[[{text:'Agentes'},{text:'Conversas'}],[{text:'Arquivos'},{text:'Andamento'}],[{text:'Interromper'},{text:'Trocar agente'}]],
  });
  const send = (text, inline) => api('sendMessage', {chat_id:getChatId(),text:text.slice(0,4096),reply_markup:inline ? {inline_keyboard:inline} : keyboard()});
  const selectedKeyOrPicker = async () => {
    const target = selectedTarget();
    if (target && !target.staleSelection) return target.key;
    await showAgents(); return null;
  };
  const showHome = async () => {
    let offline = false;
    try { await refreshLive(); } catch { offline = true; }
    await send(`Controle dos agentes\n\n${destination()}\n\n${offline ? 'wmux indisponível no momento. Conversas e arquivos salvos continuam acessíveis.' : 'Use os botões abaixo. Após escolher um agente, texto, áudio e anexos vão para ele; responder a outra notificação mantém o destino daquela resposta.'}`);
  };
  const showAgents = async () => {
    await refreshLive();
    const entries = Object.entries(getActive()).sort((a,b)=>(b[1].at||0)-(a[1].at||0));
    const buttons = entries.slice(0,40).map(([key,value])=>[{text:`${selected?.key===key?'✓ ':''}${plain(value.alias || value.label).slice(0,35)} · ${value.agent} · ${key.slice(0,4)}`.slice(0,64),callback_data:`ui:select:${key}`}]);
    buttons.push([{text:'Retomar conversa salva',callback_data:'ui:sessions'},{text:'Painel',callback_data:'ui:home'}]);
    const descriptions=entries.slice(0,16).map(([key,value])=>`${plain(value.alias || value.label)} · ${value.agent} [s:${key}]${value.lastMsg ? `\n${plain(value.lastMsg).slice(0,100)}` : ''}`).join('\n\n');
    await send(`${destination()}\n\n${entries.length ? `Escolha o agente que receberá suas próximas mensagens:\n\n${descriptions}` : 'Nenhum agente ativo. Você pode retomar uma conversa salva.'}`, buttons);
  };
  const selectAgent = async key => {
    await refreshLive();
    const target = liveTarget(key);
    selected = {key,surface:target.surface,sessionId:target.sessionId,agent:target.agent,label:target.label,alias:target.alias,cwd:target.cwd};
    mkdirSync(join(home,'.claude'),{recursive:true});
    const temporary = `${statePath}.${process.pid}.tmp`;
    writeFileSync(temporary,JSON.stringify({chatId:getChatId(),selected,updatedAt:now()},null,2));
    renameSync(temporary,statePath);
    await send(`${destination()}\n\nPode enviar texto, áudio ou anexos sem digitar o ID. Use Trocar agente quando quiser mudar o destino.`);
  };
  const showStatus = async key => {
    await refreshLive();
    const targets = key ? [liveTarget(key)] : Object.entries(getActive()).map(([key,value])=>({key,...value}));
    const lines = [destination(),''];
    for (const target of targets) {
      const value = getTracker()?.status(target.surface);
      const records = Array.isArray(value) ? value : value ? [value] : [];
      const sameConversation=record=>record && record.agent===target.agent && !(record.sessionId && target.sessionId && record.sessionId!==target.sessionId);
      const receipt=records.find(record=>sameConversation(record) && !['replaced','closed'].includes(record.phase));
      const observed=getTracker()?.watchStatus?.(target.surface);
      const watch=sameConversation(observed)?observed:null;
      const newerManual=receipt && ['completed','failed'].includes(receipt.phase) && watch && ['processing','blocked','completed'].includes(watch.phase) && watch.lastActivityAt>Math.max(receipt.updatedAt||0,receipt.lastActivityAt||0);
      const record = newerManual?watch:receipt || watch;
      const native = getStates().find(s=>s.surfaceId===target.surface);
      lines.push(`${plain(target.alias || target.label)} · ${target.agent} [s:${target.key}]`);
      lines.push(record ? PHASE[record.phase] || record.phase : native?.state === 'working' ? 'Agente trabalhando; nenhuma mensagem acompanhada neste painel.' : 'Nenhuma mensagem acompanhada neste painel.');
      if (record?.lastActivityAt) lines.push(`Último sinal: ${new Date(record.lastActivityAt).toLocaleString('pt-BR')}`);
      if (record?.lastProgress || record?.reason) lines.push(plain(record.lastProgress || record.reason).slice(0,180));
      lines.push('');
    }
    if (!targets.length) lines.push('Nenhum agente ativo.');
    await send(lines.join('\n'),[[{text:'Atualizar',callback_data:key?`tr:status:${key}`:'ui:status'},{text:'Arquivos',callback_data:key?`tr:files:${key}`:'ui:files'}],[{text:'Painel',callback_data:'ui:home'}]]);
  };
  const interrupt = async (key,expected) => {
    await refreshLive(); const target = liveTarget(key);
    if(expected && (expected.staleSelection || expected.surface!==target.surface || expected.agent!==target.agent || expected.sessionId && target.sessionId && expected.sessionId!==target.sessionId))throw new Error('O destino mudou. Escolha o agente novamente antes de interromper.');
    await stopAgent(key,target);
    await send(`Interrupção enviada a ${plain(target.alias || target.label)} [s:${key}]. O terminal continua aberto.`,[[{text:'Andamento',callback_data:`tr:status:${key}`},{text:'Painel',callback_data:'ui:home'}]]);
  };
  const remember = (map, key, value) => {
    if (map.size >= 20) map.delete(map.keys().next().value);
    map.set(key,{...value,createdAt:now()});
  };
  const checkedMenu = (map,key) => {
    const menu=map.get(key);
    if (!menu || now()-menu.createdAt>30*60*1000) throw new Error('Esse catálogo expirou. Abra Arquivos novamente.');
    return menu;
  };
  const showProjectPage = async (list,page=0) => {
    if (!Number.isInteger(page)||page<0||page>=Math.max(1,list.length)) throw new Error('Página de projetos inválida.');
    const buttons=[],descriptions=[];
    for (const [index,project] of list.slice(page,page+8).entries()) {
      const id=token();remember(projects,id,{project});
      const name=`${page+index+1}. ${plain(project.label || basename(project.cwd))}`;
      descriptions.push(`${name}\n${project.cwd.slice(-160)}`);
      buttons.push([{text:name.slice(0,64),callback_data:`pr:${id}`}]);
    }
    const nav=[];
    if (page>0) {const id=token();remember(projects,id,{list,page:Math.max(0,page-8)});nav.push({text:'Anteriores',callback_data:`pp:${id}`});}
    if (page+8<list.length) {const id=token();remember(projects,id,{list,page:page+8});nav.push({text:'Próximos',callback_data:`pp:${id}`});}
    if(nav.length)buttons.push(nav);
    buttons.push([{text:'Painel',callback_data:'ui:home'}]);
    await send(list.length?`Escolha o projeto para consultar os arquivos recentes:\n\n${descriptions.join('\n\n')}`:'Nenhum projeto conhecido. Abra um agente na pasta do projeto primeiro.',buttons);
  };
  const showProjects = async query => {
    const found=new Map();
    for(const item of await getProjects()) {
      if(typeof item.cwd!=='string'||!existsSync(item.cwd))continue;
      const key=pathKey(item.cwd);
      if(key===pathKey(home))continue;
      if(query&&!`${item.label||''} ${item.cwd}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()))continue;
      if(!found.has(key))found.set(key,{cwd:item.cwd,label:item.label||basename(item.cwd)});
    }
    await showProjectPage([...found.values()]);
  };
  const sendFilePage = async (id,offset=0) => {
    const menu=checkedMenu(fileMenus,id),all=menu.files;
    if(!Number.isInteger(offset)||offset<0||offset>=Math.max(1,all.length))throw new Error('Página de arquivos inválida.');
    const lines=[`Arquivos recentes · ${menu.label}`,`${Math.min(offset+1,all.length)} a ${Math.min(offset+8,all.length)} de ${all.length}`],buttons=[];
    for(const file of all.slice(offset,offset+8)) {
      lines.push(`${file.name} · ${(file.bytes/1024).toFixed(1)} KB · ${new Date(file.modifiedAt).toLocaleString('pt-BR')}`);
      buttons.push([{text:`Receber ${file.name}`.slice(0,64),callback_data:`af:${id}:${file.id}`}]);
    }
    if(!all.length)lines.push('Nenhum PDF, planilha, vídeo ou documento encontrado neste projeto.');
    const nav=[];
    if(offset>0)nav.push({text:'Mais recentes',callback_data:`fp:${id}:${Math.max(0,offset-8)}`});
    if(offset+8<all.length)nav.push({text:'Mais antigos',callback_data:`fp:${id}:${offset+8}`});
    if(nav.length)buttons.push(nav);
    buttons.push([{text:'Trocar projeto',callback_data:'ui:projects'},{text:'Atualizar',callback_data:`fr:${id}`}],[{text:'Painel',callback_data:'ui:home'}]);
    await send(lines.join('\n\n'),buttons);
  };
  const openFiles = async (cwd,target=null) => {
    if(!target) {
      const chosen=selectedTarget();
      if(chosen&&!chosen.staleSelection&&chosen.cwd&&pathKey(chosen.cwd)===pathKey(cwd))target=chosen;
      else {
        const matches=Object.entries(getActive()).filter(([,value])=>value.cwd&&pathKey(value.cwd)===pathKey(cwd));
        if(matches.length===1)target={key:matches[0][0],...matches[0][1]};
      }
    }
    const files=listProjectFiles(cwd,{home,limit:1000});
    const id=token();remember(fileMenus,id,{cwd,label:basename(cwd),files,target});
    await sendFilePage(id);
  };
  const showFiles = async key => {
    const target=key?liveTarget(key):selectedTarget();
    if(target&&!target.staleSelection&&target.cwd) {
      try {await openFiles(target.cwd,target);return;}
      catch(error) {if(pathKey(target.cwd)!==pathKey(home))throw error;}
    }
    await showProjects('');
  };
  const resend = async (menuId,fileId) => {
    const menu=checkedMenu(fileMenus,menuId),file=menu.files.find(f=>f.id===fileId);
    if(!file)throw new Error('Arquivo não encontrado no catálogo. Atualize a lista.');
    const canonical=realpathSync(file.path),info=statSync(canonical);
    if(pathKey(canonical)!==pathKey(file.path)||!info.isFile()||info.size!==file.bytes||info.mtimeMs!==file.modifiedAt)throw new Error('O arquivo foi alterado ou movido. Atualize a lista antes de enviar.');
    const key=`${menuId}:${fileId}`;
    if(uploading.has(key))throw new Error('Esse arquivo já está sendo enviado.');
    uploading.add(key);
    try {
      let surface='';
      if(menu.target) {
        try {
          await refreshLive();const current=getActive()[menu.target.key];
          if(current && current.surface===menu.target.surface && current.agent===menu.target.agent && !(current.sessionId && menu.target.sessionId && current.sessionId!==menu.target.sessionId))surface=current.surface;
        } catch {}
      }
      await sendFile(file.path,{surface,caption:`${menu.label} · ${file.name}`});
      try {recordSentFile(file.path,{home,projectDir:menu.cwd,surface:menu.target?.surface||''});} catch {}
    } finally {uploading.delete(key);}
  };
  const handleCallback = async q => {
    if(!authorized(q.message?.chat))return false;
    const data=String(q.data||'');
    if(!/^(?:ui:|tr:|pr:|pp:|af:|fp:|fr:)/.test(data))return false;
    await api('answerCallbackQuery',{callback_query_id:q.id});
    if(data==='ui:home')await showHome();
    else if(data==='ui:agents')await showAgents();
    else if(data==='ui:sessions')await showSessions();
    else if(data==='ui:projects')await showProjects('');
    else if(data==='ui:files') {await refreshLive();await showFiles();}
    else if(data==='ui:status')await showStatus();
    else if(data==='ui:stop') {await refreshLive();const key=await selectedKeyOrPicker();if(key)await interrupt(key,selectedTarget());}
    else if(/^ui:select:[a-f0-9]{8}$/.test(data))await selectAgent(data.split(':')[2]);
    else if(/^tr:(status|stop|files):[a-f0-9]{8}(?::[a-f0-9]{12})?$/.test(data)) {
      const [,action,key,binding]=data.split(':');
      let expected;
      if(binding) {
        await refreshLive();
        expected=getTracker()?.actionTarget?.(key,binding);const current=liveTarget(key);
        if(!expected || ['closed','replaced'].includes(expected.phase) || expected.surface!==current.surface || expected.agent!==current.agent || expected.sessionId && current.sessionId && expected.sessionId!==current.sessionId)throw new Error('Esse botão pertence a uma conversa anterior. Abra Agentes para escolher o destino atual.');
      } else if(action==='stop') {
        expected=selectedTarget();
        if(!expected || expected.staleSelection || expected.key!==key)throw new Error('Escolha esse agente em Agentes antes de usar um botão antigo de interrupção.');
      }
      if(action==='status')await showStatus(key);
      else if(action==='stop')await interrupt(key,expected);
      else {await refreshLive();await showFiles(key);}
    } else if(/^pr:[a-f0-9]{12}$/.test(data)) {const {project}=checkedMenu(projects,data.slice(3));await openFiles(project.cwd);}
    else if(/^pp:[a-f0-9]{12}$/.test(data)) {const {list,page}=checkedMenu(projects,data.slice(3));await showProjectPage(list,page);}
    else if(/^fp:[a-f0-9]{12}:\d+$/.test(data)) {const [,id,page]=data.split(':');await sendFilePage(id,Number(page));}
    else if(/^fr:[a-f0-9]{12}$/.test(data)) {const menu=checkedMenu(fileMenus,data.slice(3));await openFiles(menu.cwd,menu.target);}
    else if(/^af:[a-f0-9]{12}:[a-f0-9]{16}$/.test(data)) {const [,id,file]=data.split(':');await resend(id,file);}
    else throw new Error('Botão inválido ou expirado. Abra /menu novamente.');
    return true;
  };
  const handleMessage = async msg => {
    if(!authorized(msg.chat))return false;
    const text=String(msg.text||'').trim(),lower=text.toLocaleLowerCase();
    if(['/menu','/painel','/start','painel'].includes(lower))await showHome();
    else if(['agentes','trocar agente','/agentes','/trocar'].includes(lower))await showAgents();
    else if(['conversas','/conversas'].includes(lower))await showSessions();
    else if(['arquivos','/arquivos'].includes(lower)) {await refreshLive().catch(()=>{});await showFiles();}
    else if(lower.startsWith('/arquivos '))await showProjects(text.slice(10).trim());
    else if(['andamento','/andamento'].includes(lower))await showStatus();
    else if(['interromper','/interromper'].includes(lower)) {await refreshLive();const key=await selectedKeyOrPicker();if(key)await interrupt(key,selectedTarget());}
    else return false;
    return true;
  };
  return {handleMessage,handleCallback,showHome,showAgents,showStatus,selectedTarget,destination,showFiles};
}
