import { FormEvent, useEffect, useMemo, useState } from 'react';
import {
  Bell, BellRing, Bot, Check, CheckCircle2, ChevronRight, Circle, Clock3,
  Command, Copy, Download, Eye, FileText, Flag, FolderKanban, Home, Inbox,
  Layers3, LockKeyhole, Menu, Mic, MoreHorizontal, Plus, Radio, RefreshCw,
  Send, Settings2, ShieldCheck, Sparkles, Users, X, Zap,
} from 'lucide-react';

type Space = 'all' | 'work' | 'life' | 'shared' | 'private';
type StepStatus = 'done' | 'current' | 'next' | 'todo';
type Step = { id: number; title: string; detail: string; owner: string; date: string; status: StepStatus };
type Task = { id: number; title: string; meta: string; time: string; tone: 'lime' | 'peach' | 'blue'; done: boolean; space: Exclude<Space, 'all'> };
type Member = { initials: string; name: string; role: string; color: string };
type Project = { title: string; summary: string; steps: Step[]; members: Member[]; shared: boolean };

const STORAGE_KEY = 'aster-assistant-state-v1';

const initialTasks: Task[] = [
  { id: 1, title: '确认供应商报价单', meta: '工作 · 智能办公系统', time: '09:30', tone: 'lime', done: false, space: 'work' },
  { id: 2, title: '给妈妈预约体检', meta: '生活 · 家庭事务', time: '14:00', tone: 'peach', done: false, space: 'life' },
  { id: 3, title: '同步产品周报', meta: '共享 · 设计协作组', time: '17:30', tone: 'blue', done: true, space: 'shared' },
  { id: 4, title: '整理旅行灵感清单', meta: '私人 · 仅此设备可见', time: '20:00', tone: 'peach', done: false, space: 'private' },
];

const defaultProject: Project = {
  title: 'Q4 智能办公系统上线',
  summary: 'Aster 正在关注这个项目的节奏，下一关键动作是完成供应商评审。',
  shared: true,
  members: [
    { initials: 'LY', name: '林一', role: '项目负责人', color: '#d9f26a' },
    { initials: 'CW', name: '陈薇', role: '产品设计', color: '#ffb995' },
    { initials: 'JM', name: 'Jason M.', role: '工程协作', color: '#9ac7ff' },
  ],
  steps: [
    { id: 1, title: '明确上线范围与成功指标', detail: '整理需求边界，锁定本次发布的核心指标', owner: '林一', date: '11 月 04 日', status: 'done' },
    { id: 2, title: '完成供应商评审', detail: '对比 3 份报价单，输出推荐方案与风险清单', owner: '林一', date: '今天 09:30', status: 'current' },
    { id: 3, title: '确认数据迁移方案', detail: '约工程与供应商开 30 分钟技术评审会', owner: 'Jason M.', date: '11 月 08 日', status: 'next' },
    { id: 4, title: '小范围试运行', detail: '邀请 8 位种子用户，收集首轮反馈', owner: '陈薇', date: '11 月 12 日', status: 'todo' },
    { id: 5, title: '修复问题并完成验收', detail: '汇总反馈，逐项关闭 P0/P1 问题', owner: '林一', date: '11 月 18 日', status: 'todo' },
    { id: 6, title: '正式上线与复盘', detail: '发布公告，记录上线数据与复盘结论', owner: '全员', date: '11 月 22 日', status: 'todo' },
  ],
};

const navItems: { id: Space; label: string; icon: typeof Home }[] = [
  { id: 'all', label: '总览', icon: Home },
  { id: 'work', label: '工作事项', icon: FolderKanban },
  { id: 'life', label: '生活事项', icon: Layers3 },
  { id: 'shared', label: '共享协作', icon: Users },
  { id: 'private', label: '私人空间', icon: LockKeyhole },
];

function readSavedState() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return { tasks: initialTasks, project: defaultProject };
    const parsed = JSON.parse(saved) as { tasks?: Task[]; project?: Project };
    return { tasks: parsed.tasks || initialTasks, project: parsed.project || defaultProject };
  } catch {
    return { tasks: initialTasks, project: defaultProject };
  }
}

function App() {
  const saved = useMemo(readSavedState, []);
  const [space, setSpace] = useState<Space>('all');
  const [tasks, setTasks] = useState<Task[]>(saved.tasks);
  const [project, setProject] = useState<Project>(saved.project);
  const [command, setCommand] = useState('');
  const [toast, setToast] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [notificationState, setNotificationState] = useState<NotificationPermission | 'unsupported'>(
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  );
  const [nextStepId, setNextStepId] = useState(() => Math.max(...saved.project.steps.map(step => step.id), 0) + 1);
  const today = new Intl.DateTimeFormat('zh-CN', { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date());

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ tasks, project }));
  }, [tasks, project]);

  useEffect(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => undefined);
    const onInstall = (event: Event) => { event.preventDefault(); setInstallPrompt(event as BeforeInstallPromptEvent); };
    window.addEventListener('beforeinstallprompt', onInstall);
    return () => window.removeEventListener('beforeinstallprompt', onInstall);
  }, []);

  useEffect(() => {
    if (!toast) return undefined;
    const timeout = window.setTimeout(() => setToast(''), 3200);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const visibleTasks = useMemo(() => space === 'all' ? tasks : tasks.filter(task => task.space === space), [space, tasks]);
  const doneSteps = project.steps.filter(step => step.status === 'done').length;
  const progress = Math.round((doneSteps / project.steps.length) * 100);

  const toggleTask = (id: number) => setTasks(current => current.map(task => task.id === id ? { ...task, done: !task.done } : task));
  const advanceStep = (id: number) => {
    setProject(current => {
      const index = current.steps.findIndex(step => step.id === id);
      if (index < 0) return current;
      return { ...current, steps: current.steps.map((step, stepIndex) => {
        if (stepIndex === index) return { ...step, status: 'done' };
        if (stepIndex === index + 1 && step.status !== 'done') return { ...step, status: 'current' };
        return step;
      }) };
    });
    setToast('阶段已完成，Aster 已将下一步设为当前任务');
  };
  const addStep = () => {
    const id = nextStepId;
    setNextStepId(current => current + 1);
    setProject(current => ({ ...current, steps: [...current.steps, { id, title: '补充一个流程步骤', detail: '描述这一阶段需要完成的交付结果', owner: '林一', date: '待安排', status: 'todo' }] }));
    setToast('已添加流程步骤，可继续调整阶段安排');
  };
  const createWorkflow = (event: FormEvent) => {
    event.preventDefault();
    const title = command.trim();
    if (!title) return;
    const generated = ['澄清目标与边界', '拆分关键交付物', '安排负责人和时间', '执行首轮行动', '检查结果并调整', '完成复盘与沉淀'];
    setProject(current => ({
      ...current,
      title: title.length > 28 ? `${title.slice(0, 28)}…` : title,
      summary: 'Aster 已根据你的描述生成流程，后续会在每个关键节点提醒你。',
      steps: generated.map((item, index) => ({ id: index + 1, title: item, detail: index === 0 ? '把期望结果、截止时间和限制条件写清楚' : 'Aster 会在上一阶段完成后给出下一步建议', owner: index === 0 ? '林一' : '待分配', date: index === 0 ? '现在' : `阶段 ${index + 1}`, status: index === 0 ? 'current' : 'todo' })),
    }));
    setCommand('');
    setToast('已生成 6 个阶段，Aster 会持续跟进');
  };
  const requestNotifications = async () => {
    if (typeof Notification === 'undefined') { setNotificationState('unsupported'); return; }
    const permission = await Notification.requestPermission();
    setNotificationState(permission);
    setToast(permission === 'granted' ? '提醒已开启，Aster 会在关键节点通知你' : '提醒未开启，可稍后在浏览器设置中允许');
  };
  const install = async () => {
    if (!installPrompt) { setToast('请在支持安装的浏览器中打开此页面'); return; }
    await installPrompt.prompt();
    setInstallPrompt(null);
  };

  return <div className="app-shell">
    <aside className={`sidebar ${menuOpen ? 'open' : ''}`}>
      <div className="brand-lockup"><div className="brand-mark"><Sparkles size={19} /></div><div><strong>aster</strong><span>个人管家</span></div><button className="close-menu" onClick={() => setMenuOpen(false)} aria-label="关闭菜单"><X size={18} /></button></div>
      <div className="profile-chip"><div className="avatar avatar-main">LY</div><div><strong>林一</strong><span>专注模式 · 进行中</span></div><MoreHorizontal size={17} /></div>
      <nav className="space-nav" aria-label="空间导航">
        <span className="nav-label">我的空间</span>
        {navItems.map(item => { const Icon = item.icon; return <button key={item.id} className={space === item.id ? 'active' : ''} onClick={() => { setSpace(item.id); setMenuOpen(false); }}><Icon size={17} /><span>{item.label}</span>{item.id === 'shared' && <b className="nav-count">3</b>}</button>; })}
      </nav>
      <div className="sidebar-rule" />
      <nav className="space-nav secondary-nav" aria-label="工具导航">
        <span className="nav-label">工具</span>
        <button onClick={() => setToast('收件箱已整理，暂无待处理消息')}><Inbox size={17} /><span>待处理收件箱</span><b className="nav-count coral">4</b></button>
        <button onClick={() => setToast('时间线视图将在下一次更新中开放')}><Clock3 size={17} /><span>时间线</span></button>
        <button onClick={() => setToast('设置面板已准备好')}><Settings2 size={17} /><span>偏好设置</span></button>
      </nav>
      <div className="sidebar-bottom"><div className="privacy-note"><ShieldCheck size={17} /><div><strong>你的空间是私密的</strong><span>仅共享你选择的项目</span></div></div><button className="install-link" onClick={install}><Download size={15} />安装到设备</button></div>
    </aside>
    <main className="workspace">
      <header className="topbar"><div className="topbar-left"><button className="menu-trigger" onClick={() => setMenuOpen(true)} aria-label="打开菜单"><Menu size={21} /></button><div className="breadcrumb"><span>{today}</span><ChevronRight size={14} /><strong>{navItems.find(item => item.id === space)?.label || '总览'}</strong></div></div><div className="topbar-actions"><button className="icon-button" title="语音输入" onClick={() => setToast('语音输入已就绪，请允许麦克风权限')}><Mic size={18} /></button><button className="icon-button notification-button" title="提醒设置" onClick={requestNotifications}><Bell size={18} />{notificationState === 'granted' && <i />}</button><div className="mini-avatar">LY</div></div></header>
      <div className="content-wrap">
        <section className="welcome-row"><div><p className="eyebrow">GOOD MORNING, LIN YI <span className="eyebrow-line" /></p><h1>今天也由我来替你<br /><em>把事情往前推。</em></h1><p className="welcome-copy">你有 <strong>{visibleTasks.filter(task => !task.done).length} 件待处理事项</strong>，以及 1 个项目正在关键节点。</p></div><div className="focus-card"><div className="focus-sun"><Zap size={17} /></div><div><span>今日专注指数</span><strong>82 <small>/ 100</small></strong></div><div className="focus-spark">↗ 12%</div></div></section>
        <form className="command-bar" onSubmit={createWorkflow}><div className="command-icon"><Bot size={20} /></div><input value={command} onChange={event => setCommand(event.target.value)} placeholder="告诉 Aster 你想完成什么，比如：下周前办好客户答谢会" aria-label="告诉 Aster 你想完成什么" /><button className="voice-command" type="button" title="语音输入" onClick={() => setToast('语音输入已就绪，请允许麦克风权限')}><Mic size={18} /></button><button className="command-submit" type="submit"><span>拆解任务</span><Send size={16} /></button><kbd><Command size={12} /> K</kbd></form>
        <div className="status-strip"><span className="status-live"><span /> Aster 助手就绪</span><span className="status-copy">描述目标后生成流程草案，可继续调整阶段和负责人</span><button onClick={() => setToast('已刷新本地任务状态') }><RefreshCw size={14} />刷新状态</button></div>
        <section className="dashboard-grid">
          <div className="main-column">
            <div className="section-heading"><div><span className="eyebrow">PROJECT IN FOCUS</span><h2>{project.title}</h2></div><button className="quiet-button" onClick={() => setToast('项目详情已是当前视图')}><MoreHorizontal size={18} /></button></div>
            <article className="project-card"><div className="project-intro"><div><div className="project-tags"><span className="tag tag-lime"><Radio size={12} />进行中</span><button className="tag tag-ghost visibility-tag" onClick={() => setProject(current => ({ ...current, shared: !current.shared }))}>{project.shared ? <><Users size={12} />共享项目</> : <><LockKeyhole size={12} />私人项目</>}</button></div><p>{project.summary}</p></div><div className="progress-ring" style={{ '--progress': `${progress * 3.6}deg` } as React.CSSProperties}><div><strong>{progress}%</strong><span>完成度</span></div></div></div><div className="project-meta"><span><Flag size={14} /> 预计 12 月 22 日完成</span><span><BellRing size={14} /> 下一提醒今天 17:30</span><span className="member-stack">{project.members.map(member => <span key={member.name} className="avatar small" style={{ background: member.color }}>{member.initials}</span>)}<b>+2</b></span></div><div className="step-list">{project.steps.map((step, index) => <StepRow key={step.id} step={step} index={index} onAdvance={advanceStep} />)}</div><button className="add-step" onClick={addStep}><Plus size={16} />添加一个步骤</button></article>
            <div className="section-heading task-heading"><div><span className="eyebrow">YOUR RHYTHM</span><h2>今天的节奏</h2></div><button className="text-button" onClick={() => setSpace('all')}>查看全部 <ChevronRight size={15} /></button></div>
            <div className="task-list">{visibleTasks.map(task => <TaskRow key={task.id} task={task} onToggle={toggleTask} />)}{visibleTasks.length === 0 && <div className="empty-row"><Inbox size={20} />这个空间还没有安排事项</div>}</div>
          </div>
          <aside className="right-column">
            <div className="section-heading"><div><span className="eyebrow">SMART FOLLOW-UP</span><h2>Aster 的建议</h2></div><Sparkles size={19} className="heading-spark" /></div>
            <div className="advice-list"><AdviceCard icon={<Clock3 size={16} />} title="提前一点准备" text="供应商评审前还有 40 分钟。要不要我把报价差异整理成一页速览？" action="生成速览" onClick={() => setToast('正在整理报价差异速览')} tone="yellow" /><AdviceCard icon={<Users size={16} />} title="需要一次交接" text="Jason 还没有确认数据迁移方案，建议今天下班前 @ 他确认时间。" action="发起提醒" onClick={() => setToast('已生成一条给 Jason 的提醒草稿')} tone="blue" /><AdviceCard icon={<ShieldCheck size={16} />} title="权限状态良好" text="这个项目对设计协作组开放，私人笔记仍只对你可见。" action="查看权限" onClick={() => setToast('共享范围：设计协作组')} tone="peach" /></div>
            <div className="section-heading collab-heading"><div><span className="eyebrow">COLLABORATION</span><h2>项目成员</h2></div><button className="quiet-button" onClick={() => setToast('邀请链接已复制')} title="复制邀请链接"><Copy size={16} /></button></div>
            <article className="collab-card">{project.members.map(member => <div className="member-row" key={member.name}><div className="avatar" style={{ background: member.color }}>{member.initials}</div><div><strong>{member.name}</strong><span>{member.role}</span></div><span className="member-online"><i />在线</span></div>)}<button className="invite-button" onClick={() => setToast('邀请链接已复制')}><Plus size={15} />邀请参与人</button></article>
            <div className="privacy-card"><div className="privacy-icon"><LockKeyhole size={17} /></div><div><strong>私人空间仅此设备可见</strong><p>当前原型保存在本机浏览器，没有同步到团队。</p></div><Eye size={16} /></div>
          </aside>
        </section>
      </div>
    </main>
    <div className="mobile-tabbar">{navItems.slice(0, 4).map(item => { const Icon = item.icon; return <button key={item.id} className={space === item.id ? 'active' : ''} onClick={() => setSpace(item.id)}><Icon size={18} /><span>{item.label.replace('事项', '')}</span></button>; })}</div>
    {toast && <div className="toast" role="status"><CheckCircle2 size={17} />{toast}</div>}
  </div>;
}

function StepRow({ step, index, onAdvance }: { step: Step; index: number; onAdvance: (id: number) => void }) {
  return <div className={`step-row ${step.status}`}><div className="step-marker">{step.status === 'done' ? <Check size={14} /> : step.status === 'current' ? <span /> : <span className="step-number">{index + 1}</span>}</div><div className="step-copy"><div className="step-title"><strong>{step.title}</strong>{step.status === 'current' && <span className="current-label">当前阶段</span>}</div><p>{step.detail}</p><div className="step-details"><span><Users size={12} />{step.owner}</span><span><Clock3 size={12} />{step.date}</span></div></div>{step.status === 'current' ? <button className="complete-step" onClick={() => onAdvance(step.id)}>完成阶段 <Check size={14} /></button> : step.status === 'done' ? <span className="done-label">已完成</span> : <ChevronRight size={17} className="step-arrow" />}</div>;
}

function TaskRow({ task, onToggle }: { task: Task; onToggle: (id: number) => void }) {
  return <div className={`task-row ${task.done ? 'is-done' : ''}`}><button className={`task-check ${task.done ? 'checked' : ''}`} onClick={() => onToggle(task.id)} aria-label={task.done ? '标记为未完成' : '标记为完成'}>{task.done ? <Check size={14} /> : <Circle size={17} />}</button><div className={`task-tone ${task.tone}`} /><div className="task-copy"><strong>{task.title}</strong><span>{task.meta}</span></div><time>{task.time}</time><button className="task-more" onClick={() => onToggle(task.id)} aria-label="切换任务状态"><MoreHorizontal size={17} /></button></div>;
}

function AdviceCard({ icon, title, text, action, onClick, tone }: { icon: React.ReactNode; title: string; text: string; action: string; onClick: () => void; tone: string }) {
  return <article className={`advice-card ${tone}`}><div className="advice-icon">{icon}</div><div className="advice-copy"><strong>{title}</strong><p>{text}</p><button onClick={onClick}>{action}<ChevronRight size={14} /></button></div></article>;
}

interface BeforeInstallPromptEvent extends Event { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }

export default App;
