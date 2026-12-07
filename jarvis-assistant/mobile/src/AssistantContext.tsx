import AsyncStorage from '@react-native-async-storage/async-storage';
import { useContext, createContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { decomposeWorkflow } from './api';
import type { Project, Task } from './types';

const STORAGE_KEY = 'aster-mobile-state-v1';

const initialTasks: Task[] = [
  { id: 1, title: '确认供应商报价单', meta: '工作 · 智能办公系统', time: '09:30', tone: 'lime', done: false, space: 'work' },
  { id: 2, title: '给妈妈预约体检', meta: '生活 · 家庭事务', time: '14:00', tone: 'peach', done: false, space: 'life' },
  { id: 3, title: '同步产品周报', meta: '共享 · 设计协作组', time: '17:30', tone: 'blue', done: true, space: 'shared' },
  { id: 4, title: '整理旅行灵感清单', meta: '私人 · 仅此设备可见', time: '20:00', tone: 'peach', done: false, space: 'private' },
];

const initialProject: Project = {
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
    { id: 3, title: '确认数据迁移方案', detail: '约工程与供应商开 30 分钟技术评审会', owner: 'Jason M.', date: '11 月 08 日', status: 'todo' },
    { id: 4, title: '小范围试运行', detail: '邀请 8 位种子用户，收集首轮反馈', owner: '陈薇', date: '11 月 12 日', status: 'todo' },
    { id: 5, title: '修复问题并完成验收', detail: '汇总反馈，逐项关闭 P0/P1 问题', owner: '林一', date: '11 月 18 日', status: 'todo' },
    { id: 6, title: '正式上线与复盘', detail: '发布公告，记录上线数据与复盘结论', owner: '全员', date: '11 月 22 日', status: 'todo' },
  ],
};

type ContextValue = {
  tasks: Task[];
  project: Project;
  loading: boolean;
  toggleTask: (id: number) => void;
  advanceStep: (id: number) => void;
  addStep: () => void;
  toggleSharing: () => void;
  createWorkflow: (goal: string) => Promise<{ source: 'server' | 'local' }>;
};

const AssistantContext = createContext<ContextValue | null>(null);

export function AssistantProvider({ children }: { children: ReactNode }) {
  const [tasks, setTasks] = useState(initialTasks);
  const [project, setProject] = useState(initialProject);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    AsyncStorage.getItem(STORAGE_KEY).then(value => {
      if (!value) return;
      try {
        const saved = JSON.parse(value) as { tasks?: Task[]; project?: Project };
        if (saved.tasks) setTasks(saved.tasks);
        if (saved.project) setProject(saved.project);
      } catch {
        // Ignore an incomplete local snapshot and keep the starter state.
      }
    });
  }, []);

  useEffect(() => {
    AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ tasks, project })).catch(() => undefined);
  }, [tasks, project]);

  const value = useMemo<ContextValue>(() => ({
    tasks,
    project,
    loading,
    toggleTask: id => setTasks(current => current.map(task => task.id === id ? { ...task, done: !task.done } : task)),
    advanceStep: id => setProject(current => {
      const index = current.steps.findIndex(step => step.id === id);
      if (index < 0) return current;
      return { ...current, steps: current.steps.map((step, stepIndex) => stepIndex === index ? { ...step, status: 'done' } : stepIndex === index + 1 ? { ...step, status: 'current' } : step) };
    }),
    addStep: () => setProject(current => ({ ...current, steps: [...current.steps, { id: Math.max(...current.steps.map(step => step.id), 0) + 1, title: '补充一个流程步骤', detail: '描述这一阶段需要完成的交付结果', owner: '我自己', date: '待安排', status: 'todo' }] })),
    toggleSharing: () => setProject(current => ({ ...current, shared: !current.shared })),
    createWorkflow: async goal => {
      setLoading(true);
      try {
        const workflow = await decomposeWorkflow(goal);
        setProject(current => ({ ...current, ...workflow }));
        return { source: process.env.EXPO_PUBLIC_API_URL && !process.env.EXPO_PUBLIC_OFFLINE_DEMO ? 'server' : 'local' };
      } finally {
        setLoading(false);
      }
    },
  }), [tasks, project, loading]);

  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>;
}

export function useAssistant() {
  const context = useContext(AssistantContext);
  if (!context) throw new Error('AssistantProvider is missing');
  return context;
}
