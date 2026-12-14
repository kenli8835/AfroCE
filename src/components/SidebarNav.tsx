export type NavViewId =
  | 'ceTest'
  | 'ceData'
  | 'ceFactors'
  | 'ceLimits'
  | 'ceHistory'
  | 'ceTools';

export interface SidebarNavProps {
  readonly activeView: NavViewId;
  readonly logoSrc: string;
  readonly onSelectView: (view: NavViewId) => void;
}

const NAV_ITEMS: ReadonlyArray<{
  readonly id: NavViewId;
  readonly label: string;
  readonly title: string;
  readonly icon: string;
  readonly extraPath?: string;
  readonly circle?: { cx: number; cy: number; r: number }[];
  readonly enabled?: boolean;
}> = [
  {
    id: 'ceTest',
    label: '主界面',
    title: 'CE 主界面',
    icon: 'M3 12h4l2.5-6 4 12 2.5-6H21',
    extraPath: 'M4 19h16',
    enabled: true,
  },
  {
    id: 'ceData',
    label: '数据',
    title: '数据显示与终测',
    icon: 'M4 6h16M4 12h16M4 18h16',
    enabled: true,
  },
  {
    id: 'ceFactors',
    label: '因子',
    title: '5通道因子与损耗',
    enabled: true,
    icon: 'M4 7h16M4 12h16M4 17h10',
    circle: [{ cx: 18, cy: 17, r: 2.5 }],
  },
  {
    id: 'ceLimits',
    label: '限值',
    title: '限值表管理',
    enabled: true,
    icon: 'M4 18L9 9l5 5 6-8',
    extraPath: 'M4 6h16M4 12h6',
  },
  {
    id: 'ceHistory',
    label: '档案',
    title: '历史档案与报告',
    icon: 'M12 8v4l3 2',
    circle: [{ cx: 12, cy: 12, r: 8.5 }],
    enabled: true,
  },
  {
    id: 'ceTools',
    label: '设置',
    title: '设置',
    enabled: true,
    icon: 'M4 7h9M17 7h3M4 17h3M11 17h9',
    circle: [
      { cx: 15, cy: 7, r: 2.2 },
      { cx: 9, cy: 17, r: 2.2 },
    ],
  },
];

export function SidebarNav({ activeView, logoSrc, onSelectView }: SidebarNavProps) {
  return (
    <aside className="side" data-testid="sidebar-nav" aria-label="左侧功能导航">
      <div className="brand">
        <img className="brand-logo" src={logoSrc} alt="AfroCE" />
      </div>

      <nav className="nav">
        {NAV_ITEMS.map((item) => {
          const active = item.id === activeView;
          return (
            <button
              key={item.id}
              type="button"
              data-testid={`nav-${item.id}`}
              data-view={item.id}
              title={item.title}
              aria-label={item.title}
              disabled={!item.enabled}
              onClick={() => {
                if (item.enabled) onSelectView(item.id);
              }}
              className={`nav-item ${active ? 'is-active' : ''}`}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.6}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d={item.icon} />
                {item.extraPath && <path d={item.extraPath} />}
                {item.circle?.map((c, i) => (
                  <circle key={i} cx={c.cx} cy={c.cy} r={c.r} />
                ))}
              </svg>
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>
    </aside>
  );
}
