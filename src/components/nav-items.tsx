import type { ReactNode } from "react";

import {
  IconArchive,
  IconArrowUpDown,
  IconBadgeCheck,
  IconBell,
  IconBlocks,
  IconBookOpen,
  IconBot,
  IconBraces,
  IconCalendarClock,
  IconContainer,
  IconDashboard,
  IconDownload,
  IconFileCode,
  IconFilm,
  IconFolder,
  IconGauge,
  IconGlobe,
  IconHeartPulse,
  IconImage,
  IconKey as IconKeyGlyph,
  IconKeyRound,
  IconLink,
  IconListChecks,
  IconMegaphone,
  IconMonitorCog,
  IconPlug,
  IconRocket,
  IconScrollText,
  IconServer as IconServerGlyph,
  IconSettings,
  IconSignal,
  IconSiren,
  IconSparkles,
  IconTerminal,
  IconTerminalSquare,
  IconTicket,
  IconBuilding, IconUsers,
  IconWallet,
  IconWorkflow,
} from "./nav-icons";

export interface AppNavItem {
  href: string;
  labelKey: string;
  fallbackLabel: string;
  /** One plain sentence saying what the page is for, beside its siblings (`nav.desc.*`). */
  descKey: string;
  icon: ReactNode;
}

export interface AppNavGroup {
  id: string;
  labelKey: string;
  fallbackLabel: string;
  items: AppNavItem[];
}

/* Glyphs still imported by individual pages. */
export const IconKey = () => <IconKeyGlyph size={18} />;
export const IconCode = () => <IconBraces size={18} />;

/**
 * The navigation, in the order people come to do things: watch their servers, move files, run apps, automate and
 * approve work, ask AI and raise tickets. The last two groups are the platform's own: keeping the Hub running (its
 * health, host, backups and public status board) and the organization around it (settings, customers, accounts,
 * audit, API). Every page has its own glyph.
 */
const mainNavGroups: AppNavGroup[] = [
  {
    id: "overview",
    labelKey: "nav.group.overview",
    fallbackLabel: "Overview",
    items: [
      { href: "/dashboard", labelKey: "nav.dashboard", fallbackLabel: "Dashboard", descKey: "nav.desc.dashboard", icon: <IconDashboard /> },
      { href: "/notifications", labelKey: "nav.notifications", fallbackLabel: "Notifications", descKey: "nav.desc.notifications", icon: <IconBell /> },
      { href: "/announcements", labelKey: "nav.announcements", fallbackLabel: "Announcements", descKey: "nav.desc.announcements", icon: <IconMegaphone /> },
    ],
  },
  {
    id: "servers",
    labelKey: "nav.group.servers",
    fallbackLabel: "Servers & monitoring",
    items: [
      { href: "/servers", labelKey: "nav.servers", fallbackLabel: "Servers", descKey: "nav.desc.servers", icon: <IconServerGlyph /> },
      { href: "/vps-status", labelKey: "nav.vps-status", fallbackLabel: "Node status", descKey: "nav.desc.vps-status", icon: <IconSignal /> },
      { href: "/traffic", labelKey: "nav.traffic", fallbackLabel: "Traffic", descKey: "nav.desc.traffic", icon: <IconArrowUpDown /> },
      { href: "/alert-rules", labelKey: "nav.alert-rules", fallbackLabel: "Alert rules", descKey: "nav.desc.alert-rules", icon: <IconSiren /> },
      { href: "/cost-summary", labelKey: "nav.cost-summary", fallbackLabel: "Costs", descKey: "nav.desc.cost-summary", icon: <IconWallet /> },
    ],
  },
  {
    id: "files",
    labelKey: "nav.group.files",
    fallbackLabel: "Files & transfer",
    items: [
      { href: "/files", labelKey: "nav.storage", fallbackLabel: "Files", descKey: "nav.desc.storage", icon: <IconFolder /> },
      { href: "/downloads", labelKey: "nav.downloads", fallbackLabel: "Downloads", descKey: "nav.desc.downloads", icon: <IconDownload /> },
      { href: "/shares", labelKey: "nav.share-links", fallbackLabel: "Share links", descKey: "nav.desc.share-links", icon: <IconLink /> },
      { href: "/media", labelKey: "nav.media", fallbackLabel: "Media", descKey: "nav.desc.media", icon: <IconFilm /> },
      { href: "/image-bed", labelKey: "nav.image-bed", fallbackLabel: "Image links", descKey: "nav.desc.image-bed", icon: <IconImage /> },
    ],
  },
  {
    id: "apps",
    labelKey: "nav.group.apps",
    fallbackLabel: "Apps",
    items: [
      { href: "/quick-services", labelKey: "nav.quickservice", fallbackLabel: "Quick services", descKey: "nav.desc.quickservice", icon: <IconBlocks /> },
      { href: "/docker", labelKey: "nav.docker", fallbackLabel: "Docker", descKey: "nav.desc.docker", icon: <IconContainer /> },
      { href: "/deployments", labelKey: "nav.deployments", fallbackLabel: "App deployment", descKey: "nav.desc.deployments", icon: <IconRocket /> },
    ],
  },
  {
    id: "automation",
    labelKey: "nav.group.automation",
    fallbackLabel: "Automation & approvals",
    items: [
      { href: "/commands", labelKey: "nav.commands", fallbackLabel: "Run command", descKey: "nav.desc.commands", icon: <IconTerminal /> },
      { href: "/operation-tasks", labelKey: "nav.operation-tasks", fallbackLabel: "Tasks", descKey: "nav.desc.operation-tasks", icon: <IconListChecks /> },
      { href: "/requests", labelKey: "nav.requests", fallbackLabel: "Approvals", descKey: "nav.desc.requests", icon: <IconBadgeCheck /> },
      { href: "/templates", labelKey: "nav.command-templates", fallbackLabel: "Command templates", descKey: "nav.desc.command-templates", icon: <IconTerminalSquare /> },
      { href: "/snippets", labelKey: "nav.snippets", fallbackLabel: "Snippets", descKey: "nav.desc.snippets", icon: <IconBraces /> },
      { href: "/scheduled-tasks", labelKey: "nav.scheduled-tasks", fallbackLabel: "Scheduled tasks", descKey: "nav.desc.scheduled-tasks", icon: <IconCalendarClock /> },
      { href: "/playbooks", labelKey: "nav.playbooks", fallbackLabel: "Playbook automation", descKey: "nav.desc.playbooks", icon: <IconWorkflow /> },
    ],
  },
  {
    id: "ai",
    labelKey: "nav.group.ai",
    fallbackLabel: "AI & knowledge",
    items: [
      { href: "/ai", labelKey: "nav.ai", fallbackLabel: "AI assistant", descKey: "nav.desc.ai", icon: <IconSparkles /> },
      { href: "/ai-ops", labelKey: "nav.ai-ops", fallbackLabel: "AI ops", descKey: "nav.desc.ai-ops", icon: <IconBot /> },
      { href: "/knowledge", labelKey: "nav.knowledge", fallbackLabel: "Knowledge", descKey: "nav.desc.knowledge", icon: <IconBookOpen /> },
    ],
  },
  {
    id: "tickets",
    labelKey: "nav.group.tickets",
    fallbackLabel: "Tickets & integrations",
    items: [
      { href: "/tickets", labelKey: "nav.tickets", fallbackLabel: "Tickets & requests", descKey: "nav.desc.tickets", icon: <IconTicket /> },
      { href: "/itsm", labelKey: "nav.itsm", fallbackLabel: "ITSM", descKey: "nav.desc.itsm", icon: <IconPlug /> },
    ],
  },
];

const systemNavGroups: AppNavGroup[] = [
  {
    id: "platform",
    labelKey: "nav.group.platform",
    fallbackLabel: "Platform operations",
    items: [
      { href: "/health", labelKey: "nav.health", fallbackLabel: "Platform health", descKey: "nav.desc.health", icon: <IconHeartPulse /> },
      { href: "/monitoring", labelKey: "nav.monitoring", fallbackLabel: "Hub host", descKey: "nav.desc.monitoring", icon: <IconGauge /> },
      { href: "/backups", labelKey: "nav.backup", fallbackLabel: "Backups & migration", descKey: "nav.desc.backup", icon: <IconArchive /> },
      { href: "/status", labelKey: "nav.status", fallbackLabel: "Status board", descKey: "nav.desc.status", icon: <IconGlobe /> },
      { href: "/public-status", labelKey: "nav.publicStatusAdmin", fallbackLabel: "Status board settings", descKey: "nav.desc.publicStatusAdmin", icon: <IconMonitorCog /> },
    ],
  },
  {
    id: "organization",
    labelKey: "nav.group.organization",
    fallbackLabel: "Organization & system",
    items: [
      { href: "/settings", labelKey: "nav.settings", fallbackLabel: "Settings", descKey: "nav.desc.settings", icon: <IconSettings /> },
      { href: "/customers", labelKey: "nav.customers", fallbackLabel: "Customers", descKey: "nav.desc.customers", icon: <IconBuilding /> },
      { href: "/users", labelKey: "nav.users", fallbackLabel: "Users", descKey: "nav.desc.users", icon: <IconUsers /> },
      { href: "/audit", labelKey: "nav.audit", fallbackLabel: "Audit log", descKey: "nav.desc.audit", icon: <IconScrollText /> },
      { href: "/api-tokens", labelKey: "nav.api-tokens", fallbackLabel: "API tokens", descKey: "nav.desc.api-tokens", icon: <IconKeyRound /> },
      { href: "/api-docs", labelKey: "nav.api-docs", fallbackLabel: "API docs", descKey: "nav.desc.api-docs", icon: <IconFileCode /> },
    ],
  },
];

/** Every group in sidebar order: the one list the sidebar, drawer, breadcrumbs, search, shortcuts and feature map read. */
export const navGroups: AppNavGroup[] = [...mainNavGroups, ...systemNavGroups];

/** Every navigation page, flat, in sidebar order. */
export const navItems: AppNavItem[] = navGroups.flatMap((group) => group.items);

/** The route catalog lists the daily pages apart from the platform's own upkeep (the last two groups). */
export const mainNavItems: AppNavItem[] = mainNavGroups.flatMap((group) => group.items);
export const systemNavItems: AppNavItem[] = systemNavGroups.flatMap((group) => group.items);

// Keep the fixed mobile bar focused on the daily operator loop. Traffic and
// other secondary views remain available from the drawer and global search;
// active operation tasks need a persistent shortcut for queued work.
const mobileNavHrefs = ["/dashboard", "/servers", "/operation-tasks", "/files"] as const;

export const mobileNavItems: AppNavItem[] = mobileNavHrefs.map((href) => {
  const item = navItems.find((navItem) => navItem.href === href);
  if (!item) {
    throw new Error(`Missing mobile navigation item for href: ${href}`);
  }
  return item;
});

export type NavLocation = { group: AppNavGroup; item: AppNavItem };

/**
 * The navigation entry a pathname belongs to: exact match first, then the
 * longest href that is a real path prefix (`/files/search` → `/files`), never
 * a sibling (`/ai-ops` is not under `/ai`).
 */
export function findNavLocation(pathname: string): NavLocation | null {
  const path = pathname === "/" ? "/dashboard" : pathname;
  let best: NavLocation | null = null;
  for (const group of navGroups) {
    for (const item of group.items) {
      if (path === item.href || path.startsWith(`${item.href}/`)) {
        if (!best || item.href.length > best.item.href.length) best = { group, item };
      }
    }
  }
  return best;
}
