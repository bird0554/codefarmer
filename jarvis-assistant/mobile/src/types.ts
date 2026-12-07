export type Space = 'all' | 'work' | 'life' | 'shared' | 'private';
export type StepStatus = 'done' | 'current' | 'todo';

export type Step = {
  id: number;
  title: string;
  detail: string;
  owner: string;
  date: string;
  status: StepStatus;
};

export type Task = {
  id: number;
  title: string;
  meta: string;
  time: string;
  space: Exclude<Space, 'all'>;
  done: boolean;
  tone: 'lime' | 'peach' | 'blue';
};

export type Project = {
  title: string;
  summary: string;
  shared: boolean;
  members: { initials: string; name: string; role: string; color: string }[];
  steps: Step[];
};
