import { useState } from 'react';
import { AppLogo } from './AppLogo';
import { Icon, type IconName } from './Icon';
import { useAuth } from '../auth/AuthContext';
import styles from '../styles/Sidebar.module.css';

interface NavItem {
  id: string;
  label: string;
  icon: IconName;
}

// Sidebar entries come from the database (app_menus filtered by the user's
// permissions, via get_my_access). Hiding a link is a UX nicety only — the
// real access boundary is enforced server-side by RLS and the RPCs. Icon
// names from the database are checked against the icons bundled in the app.
const KNOWN_ICONS = new Set<string>([
  'printer', 'dashboard', 'history', 'reports', 'settings', 'info', 'menu', 'print', 'table', 'foodMenu', 'orders', 
  'refresh', 'plus', 'check', 'trash', 'lock', 'logout', 'user', 'users', 'edit', 'view', 'save','taxIcon','kotIcon', 
  'download', 'kdsIcon', 'upload', 'minus', 'timer', 'cloudOff', 'cloudUpload',
]);

interface SidebarProps {
  active: string;
  onNavigate: (id: string) => void;
}

export function Sidebar({ active, onNavigate }: SidebarProps) {
  const { access } = useAuth();
  const [collapsed, setCollapsed] = useState(
    () => localStorage.getItem('sidebarCollapsed') === 'true',
  );

  const toggle = () => {
    setCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem('sidebarCollapsed', String(next));
      return next;
    });
  };

  const navItems: NavItem[] = (access?.menus ?? []).map((m) => ({
    id: m.code,
    label: m.label,
    icon: (KNOWN_ICONS.has(m.icon) ? m.icon : 'info') as IconName,
  }));

  return (
    <aside className={`${styles.sidebar} ${collapsed ? styles.collapsed : ''}`}>
      <div className={styles.logo} onClick={toggle}>
          <AppLogo size={32} />
          {!collapsed && <span className={styles.logoText}>Virunthagam</span>}
      </div>

      <nav>
        {navItems.map((item) => (
          <button
            key={item.id}
            className={`${styles.navItem} ${active === item.id ? styles.navActive : ''}`}
            onClick={() => onNavigate(item.id)}
          >
            <Icon name={item.icon} size={20} />
            {!collapsed && <span className={styles.navText}>{item.label}</span>}
          </button>
        ))}
      </nav>
    </aside>
  );
}
