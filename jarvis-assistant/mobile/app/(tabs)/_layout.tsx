import { Tabs } from 'expo-router';
import { Bell, FolderKanban, Home, Settings2 } from 'lucide-react-native';
import { COLORS } from '@/src/ui';

export default function TabLayout() {
  return <Tabs screenOptions={{ headerShown: false, tabBarActiveTintColor: COLORS.navy, tabBarInactiveTintColor: '#9da4ab', tabBarStyle: { backgroundColor: '#fcfbf7', borderTopColor: '#e5e3dc', height: 74, paddingTop: 8 }, tabBarLabelStyle: { fontSize: 10, fontWeight: '600', marginBottom: 6 } }}>
    <Tabs.Screen name="index" options={{ title: '今天', tabBarIcon: ({ color }) => <Home size={20} color={color} /> }} />
    <Tabs.Screen name="projects" options={{ title: '项目', tabBarIcon: ({ color }) => <FolderKanban size={20} color={color} /> }} />
    <Tabs.Screen name="inbox" options={{ title: '待处理', tabBarIcon: ({ color }) => <Bell size={20} color={color} /> }} />
    <Tabs.Screen name="settings" options={{ title: '设置', tabBarIcon: ({ color }) => <Settings2 size={20} color={color} /> }} />
  </Tabs>;
}
