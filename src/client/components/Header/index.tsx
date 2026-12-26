import { useStore } from '@/client/store';
import { localeLabel } from '@/client/store/modules/setting';
import {
  CodeOutlined,
  FileTextOutlined,
  LogoutOutlined,
  MailOutlined,
  MoonOutlined,
  SettingOutlined,
  SunOutlined,
  UserOutlined,
} from '@ant-design/icons';
import {
  Avatar,
  Button,
  Dropdown,
  Flex,
  Select,
  Switch,
  theme,
  Typography,
} from 'antd';
import type { ItemType } from 'antd/es/menu/interface';
import { observer } from 'mobx-react-lite';
import { useLocation, useNavigate } from 'react-router-dom';
import './index.scss';

const { useToken } = theme;

const Header = () => {
  const userStore = useStore('user');
  const authStore = useStore('auth');
  const settingStore = useStore('setting');
  const currentUser = userStore.currentUser;
  const navigate = useNavigate();
  const location = useLocation();
  const { token } = useToken();

  const navItems = [
    {
      key: '/terminal',
      icon: <CodeOutlined />,
      label: settingStore.tr('Terminal'),
    },
    {
      // 知识库是服务端静态挂载的目录（非 SPA 路由），整页跳转
      key: '/kb',
      href: '/kb',
      icon: <FileTextOutlined />,
      label: settingStore.tr('Knowledge base'),
    },
    {
      key: '/emails',
      icon: <MailOutlined />,
      label: settingStore.tr('Emails'),
    },
  ];

  const items: ItemType[] = [
    {
      key: 'theme',
      type: 'submenu',
      icon: settingStore.mode === 'dark' ? <MoonOutlined /> : <SunOutlined />,
      label: settingStore.tr('Theme'),
      children: [
        {
          type: 'item',
          key: 'theme-switch',
          label: (
            <Switch
              onClick={(_, e) => e.stopPropagation()}
              unCheckedChildren={<SunOutlined />}
              checkedChildren={<MoonOutlined />}
              checked={settingStore.mode === 'dark'}
              onChange={() => settingStore.toggleMode()}
            />
          ),
        },
      ],
    },
    {
      key: 'language',
      type: 'submenu',
      icon: <SettingOutlined />,
      label: settingStore.tr('Language'),
      children: [
        {
          key: 'language-select',
          type: 'item',
          label: (
            <Select
              onClick={e => e.stopPropagation()}
              value={settingStore.lang}
              onChange={value => {
                settingStore.setLang(value);
              }}
              options={settingStore.locales.map(code => ({
                label: localeLabel(code),
                value: code,
              }))}
              style={{ minWidth: 100 }}
            />
          ),
        },
      ],
    },
    {
      type: 'divider',
      key: 'divider',
    },
    {
      key: 'logout',
      icon: <LogoutOutlined />,
      label: settingStore.tr('Logout'),
      type: 'item',
      onClick: async () => {
        await authStore.signOut({});
        navigate('/login');
      },
    },
  ];

  return (
    <>
      <Flex
        wrap={false}
        align="middle"
        className="header"
        style={{
          backgroundColor: token.colorBgContainer,
          borderBottom: `1px solid ${token.colorBorder}`,
        }}
      >
        <Typography.Title
          className="logo"
          level={3}
          onClick={() => navigate('/terminal')}
        >
          Langvis
        </Typography.Title>

        <Flex gap={4} className="nav-links">
          {navItems.map(item =>
            'href' in item ? (
              <Button
                key={item.key}
                type="text"
                icon={item.icon}
                href={item.href}
                target="_blank"
              >
                {item.label}
              </Button>
            ) : (
              <Button
                key={item.key}
                type={location.pathname === item.key ? 'primary' : 'text'}
                icon={item.icon}
                onClick={() => navigate(item.key)}
              >
                {item.label}
              </Button>
            ),
          )}
        </Flex>

        <span className="header-divider" />

        {currentUser ? (
          <Dropdown menu={{ items }} trigger={['click']}>
            <div className="user-dropdown">
              <Avatar
                src={currentUser.image}
                alt={currentUser.name}
                size="small"
              >
                {!currentUser.image && <UserOutlined />}
              </Avatar>
              <span className="user-name">{currentUser.name}</span>
            </div>
          </Dropdown>
        ) : (
          <Avatar size="small" />
        )}
      </Flex>
      <div className="header-placeholder" />
    </>
  );
};

export default observer(Header);
