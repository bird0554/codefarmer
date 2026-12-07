import * as Notifications from 'expo-notifications';
import { AndroidImportance } from 'expo-notifications';
import { useState } from 'react';
import { Alert, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { Bell, Bot, CheckCircle2, ChevronRight, Clock3, Mic, Send, Sparkles, Users, Zap } from 'lucide-react-native';
import { useAssistant } from '@/src/AssistantContext';
import { Avatar, COLORS, Screen, SectionLabel, StepRow, styles, TaskRow } from '@/src/ui';
import type { Space } from '@/src/types';

const spaces: { id: Space; label: string }[] = [
  { id: 'all', label: '全部' }, { id: 'work', label: '工作' }, { id: 'life', label: '生活' }, { id: 'shared', label: '共享' }, { id: 'private', label: '私人' },
];

export default function HomeScreen() {
  const { tasks, project, loading, toggleTask, advanceStep, createWorkflow } = useAssistant();
  const [space, setSpace] = useState<Space>('all');
  const [command, setCommand] = useState('');
  const [message, setMessage] = useState('');
  const visibleTasks = space === 'all' ? tasks : tasks.filter(task => task.space === space);
  const progress = Math.round((project.steps.filter(step => step.status === 'done').length / project.steps.length) * 100);

  const showMessage = (value: string) => { setMessage(value); setTimeout(() => setMessage(''), 2800); };
  const submit = async () => {
    const goal = command.trim();
    if (!goal || loading) return;
    try {
      const result = await createWorkflow(goal);
      setCommand('');
      showMessage(result.source === 'server' ? '已由真实模型生成流程' : '已生成本地流程草案');
    } catch (error) {
      showMessage(error instanceof Error ? error.message : '流程拆解失败');
    }
  };
  const requestNotifications = async () => {
    if (Platform.OS === 'android') await Notifications.setNotificationChannelAsync('aster-reminders', { name: 'Aster 提醒', importance: AndroidImportance.HIGH, vibrationPattern: [0, 250, 250, 250] });
    const { status } = await Notifications.requestPermissionsAsync();
    if (status === 'granted') {
      await Notifications.scheduleNotificationAsync({ content: { title: 'Aster 提醒已开启', body: '我会在事项节点前提醒你。' }, trigger: null });
      showMessage('提醒权限已开启');
    } else Alert.alert('提醒未开启', '请在系统设置中允许 Aster 发送通知。');
  };

  return <Screen><View style={styles.mobileHeader}><View><Text style={styles.overline}>星期三 · 12 月 04 日</Text><Text style={styles.greeting}>早上好，林一</Text></View><View style={styles.headerActions}><Pressable style={styles.iconCircle} onPress={requestNotifications}><Bell size={18} color={COLORS.ink} /></Pressable><Avatar initials="LY" /></View></View>
    <View style={styles.hero}><View style={styles.heroCopy}><Text style={styles.heroKicker}>ASTER · PERSONAL OPERATING SYSTEM</Text><Text style={styles.heroTitle}>今天也由我来替你{`\n`}把事情往前推。</Text><Text style={styles.heroText}>你有 <Text style={styles.heroStrong}>{tasks.filter(task => !task.done).length} 件待处理事项</Text>，以及 1 个项目正在关键节点。</Text></View><View style={styles.focusBadge}><Zap size={17} color={COLORS.navy} /><Text style={styles.focusNumber}>82</Text><Text style={styles.focusLabel}>专注</Text></View></View>
    <View style={styles.commandCard}><View style={styles.commandTop}><Bot size={20} color={COLORS.lime} /><TextInput value={command} onChangeText={setCommand} onSubmitEditing={submit} placeholder="告诉 Aster 你想完成什么" placeholderTextColor="#8897ad" style={styles.commandInput} returnKeyType="send" /><Pressable onPress={() => showMessage('语音输入已就绪，请允许麦克风权限')}><Mic size={18} color="#95a2b5" /></Pressable></View><Pressable style={styles.commandButton} onPress={submit}><Text style={styles.commandButtonText}>{loading ? '正在拆解…' : '拆解任务'}</Text><Send size={15} color={COLORS.navy} /></Pressable></View>
    <View style={styles.assistantStatus}><View style={styles.statusDot} /><Text style={styles.statusText}>Aster 助手就绪 · 可生成流程草案</Text><Sparkles size={14} color="#87991d" /></View>
    <View style={styles.spaceTabs}>{spaces.map(item => <Pressable key={item.id} onPress={() => setSpace(item.id)} style={[styles.spaceTab, space === item.id && styles.spaceTabActive]}><Text style={[styles.spaceTabText, space === item.id && styles.spaceTabTextActive]}>{item.label}</Text></Pressable>)}</View>
    <View style={styles.sectionHeader}><View><SectionLabel>PROJECT IN FOCUS</SectionLabel><Text style={styles.sectionTitle}>{project.title}</Text></View><View style={styles.progressPill}><Text style={styles.progressNumber}>{progress}%</Text><Text style={styles.progressLabel}>完成</Text></View></View>
    <View style={styles.projectCard}><View style={styles.projectTags}><View style={styles.liveTag}><View style={styles.liveTagDot} /><Text style={styles.liveTagText}>进行中</Text></View><View style={styles.sharedTag}><Users size={12} color="#8b929c" /><Text style={styles.sharedTagText}>{project.shared ? '共享项目' : '私人项目'}</Text></View></View><Text style={styles.projectSummary}>{project.summary}</Text><View style={styles.projectMeta}><Text style={styles.metaText}><Clock3 size={13} color="#9399a4" /> 下一提醒 09:30</Text><View style={styles.memberStack}>{project.members.map(member => <Avatar key={member.name} initials={member.initials} color={member.color} small />)}</View></View><View style={styles.steps}>{project.steps.slice(0, 3).map(step => <StepRow key={step.id} step={step} onAdvance={() => { advanceStep(step.id); showMessage('阶段已完成，下一阶段已激活'); }} />)}</View><Pressable style={styles.viewProject} onPress={() => showMessage('请从底部“项目”查看完整流程')}><Text style={styles.viewProjectText}>查看完整流程</Text><ChevronRight size={15} color="#738a10" /></Pressable></View>
    <View style={styles.sectionHeader}><View><SectionLabel>TODAY</SectionLabel><Text style={styles.sectionTitle}>今天的节奏</Text></View><Text style={styles.countText}>{visibleTasks.filter(task => !task.done).length} 待处理</Text></View>
    <View style={styles.taskList}>{visibleTasks.map(task => <TaskRow key={task.id} task={task} onToggle={() => toggleTask(task.id)} />)}{visibleTasks.length === 0 && <View style={styles.empty}><CheckCircle2 size={20} color="#8ca126" /><Text style={styles.emptyText}>这个空间还没有安排事项</Text></View>}</View>
    {message && <View style={styles.toast}><CheckCircle2 size={16} color={COLORS.lime} /><Text style={styles.toastText}>{message}</Text></View>}
  </Screen>;
}
