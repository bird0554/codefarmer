import type { Project, Step } from './types';

const apiUrl = process.env.EXPO_PUBLIC_OFFLINE_DEMO ? undefined : process.env.EXPO_PUBLIC_API_URL;

const localSteps = ['澄清目标与边界', '拆分关键交付物', '安排负责人和时间', '执行首轮行动', '检查结果并调整', '完成复盘与沉淀'];

export async function decomposeWorkflow(goal: string): Promise<Pick<Project, 'title' | 'summary' | 'steps'>> {
  if (apiUrl) {
    const response = await fetch(`${apiUrl.replace(/\/$/, '')}/api/workflows/decompose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal, locale: 'zh-CN' }),
    });
    if (!response.ok) throw new Error('流程服务暂时不可用');
    const data = await response.json() as { title?: string; summary?: string; steps?: Step[] };
    if (!data.title || !Array.isArray(data.steps) || data.steps.length === 0) throw new Error('流程服务返回格式不正确');
    return { title: data.title, summary: data.summary || 'Aster 已根据你的描述生成流程。', steps: data.steps.map((step, index) => ({ ...step, id: index + 1, status: index === 0 ? 'current' : 'todo' })) };
  }
  await new Promise(resolve => setTimeout(resolve, 450));
  return {
    title: goal.length > 28 ? `${goal.slice(0, 28)}…` : goal,
    summary: 'Aster 已生成一份本地流程草案。接入服务端后，步骤会根据真实项目上下文动态调整。',
    steps: localSteps.map((title, index) => ({ id: index + 1, title, detail: index === 0 ? '把期望结果、截止时间和限制条件写清楚' : 'Aster 会在上一阶段完成后给出下一步建议', owner: index === 0 ? '我自己' : '待分配', date: index === 0 ? '现在' : `阶段 ${index + 1}`, status: index === 0 ? 'current' : 'todo' })),
  };
}
