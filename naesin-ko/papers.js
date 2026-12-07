'use strict';
(() => {
  const admin=new URLSearchParams(location.search).has('admin');
  const $=id=>document.getElementById(id);
  const formats={mc5:'객관식',essay:'서술형',ox:'OX'};
  const levels={any:'난이도 제한 없음',basic:'기본',standard:'표준',advanced:'심화',unclassified:'미분류'};
  const state={catalog:[], students:[], paper:null, attempt:null, answers:{}, dirty:false, opening:0};
  const back=admin?'/admin/naesin-ko-admin.html':'/?app=naesin-ko';
  const paperSession='/api/naesin-ko/paper-staff-session';
  let redirectingToLogin=false;
  let personalSession=false;
  function openAdminLogin() {
    if (redirectingToLogin) return;
    redirectingToLogin=true;
    location.replace(back+'?open=paper');
  }
  if(admin) {
    $('page-title').textContent='시험지 만들기';
    $('space-label').textContent='시험 관리';
    $('back').href=back;
  }

  function el(tag, value, cls) {
    const node=document.createElement(tag);
    if(value!==undefined)node.textContent=value;
    if(cls)node.className=cls;
    return node;
  }
  function message(id,value,error=false) {
    const target=$(id);
    target.textContent=value;
    target.dataset.error=String(error);
  }
  function token() {
    try {
      if(admin)return localStorage.getItem('wbr.admin.token');
      const record=JSON.parse(localStorage.getItem('wbr.auth')||'null');
      return typeof record==='string'?record:record?.token||record?.t;
    } catch {return null;}
  }
  async function api(path, body) {
    const key=personalSession?null:token();
    if(!admin&&!key)throw inlineError(401,'국어브레인에 로그인해 주세요.');
    const response=await fetch('/api'+path,{method:body?'POST':'GET',cache:'no-store',
      headers:{...(key?{Authorization:'Bearer '+key}:{}),...(body?{'Content-Type':'application/json'}:{})},
      ...(body?{body:JSON.stringify(body)}:{})});
    if (admin && response.status===401) openAdminLogin();
    const value=await response.json().catch(()=>({}));
    if(!response.ok)throw inlineError(response.status,value.error||'시험지 정보를 불러오지 못했습니다.',value.availability);
    return value;
  }

  $('paper-logout').addEventListener('click',async()=>{
    const button=$('paper-logout');
    button.disabled=true;
    try {
      const response=await fetch(paperSession,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'logout'})});
      if(!response.ok)throw new Error('로그아웃하지 못했습니다. 다시 시도해 주세요.');
      openAdminLogin();
    } catch(error) { message('status',error.message,true); button.disabled=false; }
  });
  function inlineError(status,text,availability) {
    return Object.assign(new Error(text),{status,availability});
  }
  function option(value,label) {
    const node=el('option',label);
    node.value=value;
    return node;
  }
  const query=id=>'?'+new URLSearchParams({id});
  const bookKey=entry=>JSON.stringify([entry.key,entry.edition||'']);
  const gradeOrder=['중1','중2','중3','고1','고2·3','공통'];
  function chooseGrade() {
    const options=state.catalog.filter(pack=>pack.grade===$('grade').value);
    const books=new Map(options.map(pack=>[bookKey(pack),pack]));
    $('book').replaceChildren(...[...books].sort(([,a],[,b])=>a.book.localeCompare(b.book,'ko'))
      .map(([key,pack])=>option(key,pack.book+(pack.edition?' · '+pack.edition+' 개정':''))));
    chooseBook();
  }
  function chooseBook() {
    const packs=state.catalog.filter(pack=>pack.grade===$('grade').value && bookKey(pack)===$('book').value);
    const nodes=packs.sort((a,b)=>a.unit.localeCompare(b.unit,'ko',{numeric:true})).map(pack=>{
      const name=el('label',undefined,'option');
      const checkbox=el('input');
      checkbox.type='checkbox';
      checkbox.name='pack';
      checkbox.value=pack.id;
      name.append(checkbox,el('span',pack.unit));
      return name;
    });
    $('units').replaceChildren(...nodes);
  }

  async function loadList() {
    const {papers}=await api('/naesin-ko/'+(admin?'admin/':'')+'papers');
    const items=papers.map(paper=>{
      const li=el('li');
      const button=el('button',paper.title+(paper.submittedAt?' · 제출 완료':''));
      button.type='button';
      button.dataset.paperId=paper.id;
      button.setAttribute('aria-current',String(paper.id===state.paper?.id));
      button.addEventListener('click',()=>openPaper(paper.id));
      li.append(button);
      return li;
    });
    $('paper-list').replaceChildren(...(items.length?items:[el('li',admin?'저장된 시험지가 없습니다.':'아직 배정된 시험지가 없습니다.')]));
    $('list-panel').hidden=false;
  }
  function selectCurrent() {
    for(const button of $('paper-list').querySelectorAll('button')) {
      button.setAttribute('aria-current',String(button.dataset.paperId===state.paper.id));
    }
  }
  async function openPaper(id) {
    if(state.dirty && !confirm('저장하지 않은 답안이 있습니다. 다른 시험지를 열까요?'))return;
    const load=++state.opening;
    message('status','시험지를 불러오는 중입니다.');
    try {
      const value=await api('/naesin-ko/'+(admin?'admin/papers':'papers/item')+query(id));
      if(load!==state.opening)return;
      setPaper(value.paper,value.attempt);
      message('status','시험지를 열었습니다.');
      if(admin)void loadResults(id);
    } catch(error) {
      if(load===state.opening)message('status',error.message,true);
    }
  }
  function setPaper(paper,attempt) {
    state.paper=paper;
    state.attempt=attempt;
    state.answers={...attempt?.answers};
    state.dirty=false;
    selectCurrent();
    renderSheet();
    if(admin) {
      $('teacher-actions').hidden=false;
      renderKey();
      $('results').replaceChildren();
    }
  }
  function paperInfo(paper) {
    const first=paper.scope[0];
    return first.grade+' · '+first.book+(first.edition?' · '+first.edition+' 개정':'')+' · '+paper.scope.map(pack=>pack.unit).join(', ')+' · '+levels[paper.difficulty];
  }
  function addPassage(host, html) {
    if(!html)return;
    const box=el('section',undefined,'passage');
    box.setAttribute('aria-label','문제 지문');
    // 서버 공용 지문 렌더러가 원문을 이스케이프하고 제한된 고정 마크업만 만든다.
    box.innerHTML=html;
    host.append(box);
  }
  function renderSheet() {
    const {paper,attempt}=state;
    const host=$('sheet');
    host.replaceChildren(el('h2',paper.title),el('p',paperInfo(paper),'meta'));
    if(admin)host.append(el('p','이름 ____________________','print-fields'));
    let passageId=null;
    for(const item of paper.items) {
      if(item.passageId && item.passageId!==passageId) {
        const last=paper.items.filter(question=>question.passageId===item.passageId).at(-1).number;
        host.append(el('h3',last===item.number?item.number+'번 지문':item.number+'~'+last+'번 지문','passage-range'));
        addPassage(host,paper.passages[item.passageId]);
      } else if(!item.passageId && passageId) host.append(el('h3','독립 문항','passage-range'));
      passageId=item.passageId;
      const group=el('fieldset',undefined,'question');
      const legend=el('legend',item.number+'. ');
      if (item.stemParts) for (const part of item.stemParts) {
        legend.append(part.bold?el('strong',part.text):document.createTextNode(part.text));
      }
      else legend.append(document.createTextNode(item.stem));
      legend.append(document.createTextNode(' ('+item.points+'점)'));
      group.append(legend);
      if(item.bogi)group.append(el('p','<보기> '+item.bogi,'bogi'));
      if(item.format==='essay') {
        for(const condition of item.conditions||[])group.append(el('p',condition,'muted'));
        if(admin)group.append(el('div',undefined,'blank'));
        else {
          const label=el('label','서술형 답안');
          const textarea=el('textarea');
          textarea.maxLength=1500;
          textarea.value=state.answers[item.number]||'';
          textarea.readOnly=Boolean(attempt?.submittedAt);
          textarea.addEventListener('input',()=>{state.answers[item.number]=textarea.value;state.dirty=true;});
          label.append(textarea);
          group.append(label);
        }
      } else {
        const choices=item.format==='ox'?[{no:true,text:'O'},{no:false,text:'X'}]:item.choices;
        for (const choice of choices) {
          const label=el(admin?'div':'label',undefined,'choice option');
          if(!admin) {
            const radio=el('input');
            radio.type='radio';
            radio.name='q'+item.number;
            radio.checked=state.answers[item.number]===choice.no;
            radio.disabled=Boolean(attempt?.submittedAt);
            radio.addEventListener('change',()=>{state.answers[item.number]=choice.no;state.dirty=true;});
            label.append(radio);
          }
          label.append(el('span',(item.format==='mc5'?'①②③④⑤'[choice.no-1]+' ':'')+choice.text));
          group.append(label);
        }
      }
      host.append(group);
    }
    if(paper.sources?.length)host.append(el('p','문항 출처 '+paper.sources.join(' · ')+' · 학원 내부 학습용','meta'));
    host.hidden=false;
    $('student-actions').hidden=admin;
    if(!admin) {
      $('save').disabled=$('submit').disabled=Boolean(attempt?.submittedAt);
      $('reload-answers').hidden=true;
      if(attempt?.submittedAt) {
        message('answer-status',scoreLabel(attempt.score));
      } else message('answer-status','다른 기기에서 이어 풀려면 답안을 저장하세요.');
    }
  }
  function renderKey() {
    const {paper}=state;
    const host=$('key');
    host.replaceChildren(el('h2',paper.title+' · 교사용 정답·해설'),el('p',paperInfo(paper),'meta'));
    for(const item of paper.items) {
      const section=el('section',undefined,'question');
      const answer=item.format==='ox'?(item.answer?'O':'X'):item.format==='essay'?'서술형':item.answer+'번';
      section.append(el('h3',item.number+'번 · '+answer+' ('+item.points+'점)'));
      if(item.explanation)section.append(el('p','해설 '+item.explanation,'response-text'));
      for(const [no,value] of Object.entries(item.perChoice||{})) {
        section.append(el('p','①②③④⑤'[Number(no)-1]+' '+value,'response-text'));
      }
      for(const value of item.modelAnswers||[])section.append(el('p','예시 답안 '+value,'response-text'));
      for(const row of item.rubric||[]) {
        const keywords=row.keywords?.length?' · 핵심어 '+row.keywords.join(', '):'';
        section.append(el('p','채점 기준 '+row.element+' · '+row.points+'점'+keywords,'response-text'));
      }
      host.append(section);
    }
    if(paper.sources?.length)host.append(el('p','문항 출처 '+paper.sources.join(' · '),'meta'));
    host.hidden=false;
  }
  function scoreLabel(score) {
    const essay=score.essayPending?'서술형 '+score.essayPending+'문항 검토 대기':
      score.essayTotal?'서술형 '+score.essayEarned+' / '+score.essayTotal+'점':'';
    return ['객관식·OX '+score.objectiveEarned+' / '+score.objectiveTotal+'점',essay].filter(Boolean).join(' · ');
  }
  function gradeForm(paper,result) {
    const review=el('details');
    review.append(el('summary','서술형 답안 및 채점'));
    const form=el('form');
    for (const item of paper.items.filter(question=>question.format==='essay')) {
      form.append(el('p',item.number+'번 답안 '+(result.attempt.answers[item.number]||'미응답'),'response-text'));
      for (const row of item.rubric||[]) form.append(el('p',row.element+' · '+row.points+'점','muted'));
      const label=el('label',item.number+'번 점수 (0~'+item.points+'점)');
      const input=el('input');
      input.type='number';input.name=String(item.number);input.required=true;input.min=0;input.max=item.points;
      input.value=result.attempt.score.essayPoints?.[item.number]??'';
      label.append(input);
      form.append(label);
    }
    const button=el('button','서술형 점수 저장','primary');
    button.type='submit';
    form.append(button);
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      const points=Object.fromEntries([...new FormData(form)].map(([number,score])=>[number,Number(score)]));
      button.disabled=true;
      try {
        await api('/naesin-ko/admin/papers/grade',{id:paper.id,code:result.code,revision:result.attempt.revision,points});
        if(state.paper?.id===paper.id)message('assign-status','서술형 점수를 저장했습니다.');
        await loadResults(paper.id);
      } catch(error) {
        if(state.paper?.id===paper.id)message('assign-status',error.message,true);
      } finally {button.disabled=false;}
    });
    review.append(form);
    return review;
  }
  async function loadResults(id) {
    try {
      const {results}=await api('/naesin-ko/admin/papers/results'+query(id));
      if(id!==state.paper?.id)return;
      const list=el('ul');
      const labels=new Map(state.students.map(student=>[student.code,student.name]));
      for(const result of results) {
        const attempt=result.attempt;
        const status=!attempt?'미시작':!attempt.submittedAt?'저장 중':'제출 완료 · '+scoreLabel(attempt.score);
        const li=el('li',(labels.get(result.code)||result.code)+' · '+status);
        if(attempt?.submittedAt && (attempt.score.essayPending||attempt.score.essayTotal)) li.append(gradeForm(state.paper,result));
        list.append(li);
      }
      $('results').replaceChildren(results.length?list:el('p','아직 배정된 학생이 없습니다.','muted'));
    } catch(error) {
      if(id===state.paper?.id)$('results').replaceChildren(el('p',error.message));
    }
  }

  $('grade').addEventListener('change',chooseGrade);
  $('book').addEventListener('change',chooseBook);
  function paperRequest() {
    const form=new FormData($('make-form'));
    const packIds=form.getAll('pack');
    if(!packIds.length)throw new Error('단원을 하나 이상 선택하세요.');
    const counts=Object.fromEntries(Object.keys(formats).map(format=>[format,Number(form.get(format))]));
    return {title:form.get('title'),packIds,counts,difficulty:form.get('difficulty'),
      includeUnclassifiedEssays:form.has('includeUnclassifiedEssays')};
  }
  const describeAvailability=counts=>Object.entries(counts).map(([format,n])=>formats[format]+' '+n+'문항').join(' · ');
  $('check-availability').addEventListener('click',async event=>{
    const button=event.currentTarget;
    button.disabled=true;
    message('make-status','가용 문항을 확인하고 있습니다.');
    try {
      const {availability}=await api('/naesin-ko/admin/papers/availability',paperRequest());
      message('make-status',describeAvailability(availability));
    } catch(error) {message('make-status',error.message,true);}
    finally {button.disabled=false;}
  });
  $('make-form').addEventListener('submit',async event=>{
    event.preventDefault();
    const button=event.submitter;
    button.disabled=true;
    message('make-status','문제은행에서 문항을 고르는 중입니다.');
    try {
      const {paper}=await api('/naesin-ko/admin/papers',paperRequest());
      setPaper(paper);
      message('assign-status','학생용 시험지와 교사용 해설을 확인한 뒤 인쇄하거나 배정하세요.');
      message('make-status',paper.items.length+'문항을 저장했습니다.');
      await loadList();
      await loadResults(paper.id);
    } catch(error) {
      const counts=error.availability ? ' '+describeAvailability(error.availability) : '';
      message('make-status',error.message+counts,true);
    } finally {button.disabled=false;}
  });
  $('assign-form').addEventListener('submit',async event=>{
    event.preventDefault();
    const id=state.paper?.id;
    const code=$('student').value;
    if(!id || !code)return;
    event.submitter.disabled=true;
    try {
      await api('/naesin-ko/admin/papers/assign',{id,codes:[code]});
      if(id===state.paper?.id)message('assign-status','시험지를 배정했습니다.');
      await loadResults(id);
    } catch(error) {
      if(id===state.paper?.id)message('assign-status',error.message,true);
    } finally {event.submitter.disabled=false;}
  });
  function print(mode) {
    document.body.dataset.print=mode;
    window.print();
  }
  $('print-paper').addEventListener('click',()=>print('questions'));
  $('print-key').addEventListener('click',()=>print('key'));
  window.addEventListener('afterprint',()=>{delete document.body.dataset.print;});
  window.addEventListener('beforeunload',event=>{
    if(!state.dirty)return;
    event.preventDefault();
    event.returnValue='';
  });
  async function save(submit) {
    if(!state.attempt || state.attempt.submittedAt)return;
    if(submit && !confirm('답안을 제출하면 학습 화면에서 바꿀 수 없습니다. 제출할까요?'))return;
    const id=state.paper.id, revision=state.attempt.revision;
    const answers={...state.answers};
    $('save').disabled=$('submit').disabled=true;
    message('answer-status',submit?'제출하고 있습니다.':'저장하고 있습니다.');
    try {
      const {attempt}=await api('/naesin-ko/papers/'+(submit?'submit':'save'),{id,revision,answers});
      if(state.paper.id!==id)return;
      state.attempt=attempt;
      state.dirty=JSON.stringify(state.answers)!==JSON.stringify(answers);
      if(submit) {
        state.dirty=false;
        state.answers=attempt.answers;
        renderSheet();
        void loadList();
      } else message('answer-status','답안을 저장했습니다.');
    } catch(error) {
      if(state.paper.id===id) {
        message('answer-status',error.message,true);
        $('reload-answers').hidden=error.status!==409;
      }
    } finally {
      if(state.paper.id===id)$('save').disabled=$('submit').disabled=Boolean(state.attempt?.submittedAt);
    }
  }
  $('reload-answers').addEventListener('click',()=>openPaper(state.paper.id));
  $('save').addEventListener('click',()=>save(false));
  $('submit').addEventListener('click',()=>save(true));

  async function start() {
    try {
      if(admin) {
        const identity=await fetch(paperSession,{cache:'no-store'}).then(r=>r.ok?r.json():null).catch(()=>null);
        personalSession=Boolean(identity?.name);
        if(!personalSession&&!token()){openAdminLogin();return;}
        if(personalSession){
          $('back').href='/naesin-ko/papers.html?admin';
          $('paper-teacher').textContent=identity.name;
          $('paper-account').hidden=false;
        }
        const [{packs},{students}]=await Promise.all([api('/naesin-ko/admin/papers/catalog'),api('/naesin-ko/admin/papers/students')]);
        state.catalog=packs;
        state.students=students.filter(student=>student.name);
        const grades=gradeOrder.filter(grade=>packs.some(pack=>pack.grade===grade));
        $('grade').replaceChildren(...grades.map(grade=>option(grade,grade==='공통'?'공통 자료':grade)));
        $('student').replaceChildren(option('','학생 선택'),...state.students.map(student=>option(student.code,student.name+
          (student.grade?' · '+student.grade:'')+(student.cls?' · '+student.cls:''))));
        chooseGrade();
        $('maker').hidden=false;
      }
      await loadList();
    } catch(error) {
      if (redirectingToLogin) return;
      message('status',error.message,true);
      if(error.status===401) {
        const link=el('a',' 로그인 화면으로 이동');
        link.href=back;
        $('status').append(link);
      }
    }
  }
  void start();
})();
