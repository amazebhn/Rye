import React from "react";
import { LayoutGrid, List, Search, type LucideIcon } from "lucide-react";
import MobileListControls, { PullToRefresh, SheetOptions } from "./MobileListControls";
import SidebarButton from "../shell/SidebarButton";
import { useIsMobile } from "../../utils/viewport";

export type ListView = "list" | "card";

/** One of a page's sections (Memory's "Facts & Glossary" and "Knowledge Base"). */
export interface ListPageTab {
  value: string;
  label: string;
  /** Shown instead of `label` when the page's frame is too narrow for the toolbar. */
  shortLabel?: string;
  /** A phone shows the sections as a row of their own: its label there when `label` is too long, and an icon. */
  phoneLabel?: string;
  icon?: LucideIcon;
  /** How many things the section holds; `null` while that isn't known (its place is kept). */
  count?: number | null;
}

export interface ListPageHeaderProps {
  /** Id of the title, for the section's `aria-labelledby`. */
  id: string;
  title: string;
  /**
   * One short sentence. A Settings page shows it under the title (it should fit on one line, so the
   * toolbar below starts at the same height on every page); an app page (`ListPage`) keeps it for
   * screen readers only.
   */
  description: React.ReactNode;
  query: string;
  onQueryChange: (query: string) => void;
  searchPlaceholder: string;
  searchLabel: string;
  /** The list/grid toggle. Left out (with `onViewChange`) on a page that has one view only. */
  view?: ListView;
  onViewChange?: (view: ListView) => void;
  /** The page's sections, as the app's segmented control (they are navigation, so they sit on the left). */
  tabs?: { label: string; value: string; onChange: (value: string) => void; options: ListPageTab[] };
  /**
   * A compact filter (a `list-head-select`) on the right, before the view toggle. One that only
   * applies to some sections keeps its place in the others (`list-head-reserved`, or a
   * `list-head-swap` with what the other section has there), so the toolbar doesn't move.
   */
  filters?: React.ReactNode;
  /** Turns the search field and the view toggle off, for a page with nothing to list yet. */
  disabled?: boolean;
  /**
   * Icon buttons that do something to the page (reconnect the servers), first of the controls on the
   * right. Not a plain refresh: lists refetch on their own (useSyncRefresh), and a phone pulls.
   */
  actions?: React.ReactNode;
  /** Left out on a page that only shows things (Tools); `end` can take its place. */
  primary?: { label: string; icon: LucideIcon; onClick?: () => void; disabled?: boolean; title?: string };
  /**
   * In the primary button's place on a page without one, at its width (Tools' environment picker, a
   * `list-head-select list-head-select--end`), so the view toggle is where it is on every other page.
   */
  end?: React.ReactNode;
  /**
   * Phone width (MobileListControls): the toolbar gives way to floating search and filter buttons. The
   * filter sheet holds the view toggle, then these (a page's filters and the actions it had in `actions`).
   */
  mobileFilters?: React.ReactNode;
  /** Filters changed from their defaults, for the filter button's badge. */
  mobileActiveFilters?: number;
  onResetFilters?: () => void;
  /** What pulling the list down does on a phone (re-fetch). Left out, the page has no pull to refresh. */
  onRefresh?: () => unknown;
  /** Hides the floating controls, e.g. while an opened item covers the page. */
  mobileHidden?: boolean;
}

/**
 * The heading and toolbar of a page that lists things, in the two layouts the app has for one:
 *
 * - **In a Settings page** (Skills, MCP servers, Tools, Code, Integrations), under Settings' own top
 *   bar: the heading (title + one-line description) on a row of its own, then the toolbar: search on
 *   the left; on the right, in this order, a page's own actions, its filter, the view toggle and the
 *   primary button. That is this component.
 * - **A page of its own** (Agents, SOPs, Memory): `ListPage` below, where the title, search and the
 *   primary button are the page's top bar and the sections, filter and view toggle are a row under it.
 *
 * Either way every size is fixed and the right-hand controls are placed from the right edge, so
 * switching between pages of one kind moves nothing.
 */
export default function ListPageHeader(props: ListPageHeaderProps) {
  return <Header {...props} />;
}

type Head = ListPageHeaderProps;

function PrimaryButton({ primary, phone = false }: { primary: NonNullable<Head["primary"]>; phone?: boolean }) {
  const Icon = primary.icon;
  return (
    <button
      type="button"
      className={`sop-new-btn list-head-primary${phone ? " mlc-primary" : ""}`}
      onClick={primary.onClick}
      disabled={primary.disabled}
      title={primary.title}
    >
      <Icon size={phone ? 15 : 13} aria-hidden="true" />
      {primary.label}
    </button>
  );
}

function SearchField({ query, onQueryChange, searchPlaceholder, searchLabel, disabled }: Pick<Head, "query" | "onQueryChange" | "searchPlaceholder" | "searchLabel" | "disabled">) {
  return (
    <div className="sop-search-wrap list-head-search">
      <Search size={13} className="sop-search-icon" aria-hidden="true" />
      <input
        className="sop-search-input"
        placeholder={searchPlaceholder}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        aria-label={searchLabel}
        disabled={disabled}
      />
    </div>
  );
}

function Sections({ tabs }: { tabs: NonNullable<Head["tabs"]> }) {
  return (
    <div className="sop-diff-tabs list-head-tabs" role="tablist" aria-label={tabs.label}>
      {tabs.options.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          aria-selected={tabs.value === tab.value}
          className={`sop-diff-tab${tabs.value === tab.value ? " active" : ""}`}
          onClick={() => tabs.onChange(tab.value)}
          title={tab.label}
        >
          <span className={tab.shortLabel ? "list-head-tab-long" : undefined}>{tab.label}</span>
          {tab.shortLabel && <span className="list-head-tab-short">{tab.shortLabel}</span>}
          {tab.count !== undefined && <span className="list-head-tab-count">{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

function ViewToggle({ view, onViewChange, disabled }: { view: ListView; onViewChange: (view: ListView) => void; disabled?: boolean }) {
  return (
    <div className="list-head-views" role="group" aria-label="View">
      {([["list", List, "List view"], ["card", LayoutGrid, "Grid view"]] as const).map(([mode, Icon, label]) => (
        <button
          key={mode}
          type="button"
          className={`icon-btn sop-view-btn${view === mode ? " active" : " faint"}`}
          onClick={() => onViewChange(mode)}
          aria-pressed={view === mode}
          aria-label={label}
          title={label}
          disabled={disabled}
        >
          <Icon size={14} />
        </button>
      ))}
    </div>
  );
}

/** `page`: inside `ListPage`, whose top bar holds the title, the search field and the primary button. */
function Header({
  id,
  title,
  description,
  query,
  onQueryChange,
  searchPlaceholder,
  searchLabel,
  view,
  onViewChange,
  tabs,
  filters,
  disabled = false,
  actions,
  primary,
  end,
  mobileFilters,
  mobileActiveFilters = 0,
  onResetFilters,
  onRefresh,
  mobileHidden = false,
  page = false,
}: Head & { page?: boolean }) {
  const isMobile = useIsMobile();
  const views = view !== undefined && onViewChange !== undefined && (
    <ViewToggle view={view} onViewChange={onViewChange} disabled={disabled} />
  );

  // Phone width: search, the view toggle and the page's actions float at the bottom (MobileListControls).
  // A Settings page keeps its heading here with the primary button beside it (the pill row above is the
  // page's top bar); an app page has both in its top bar.
  if (isMobile) {
    const hasViews = view !== undefined && onViewChange !== undefined;
    const controls = !disabled && (
      <MobileListControls
        query={query}
        onQueryChange={onQueryChange}
        searchLabel={searchLabel}
        searchPlaceholder={searchPlaceholder}
        filters={
          hasViews || mobileFilters ? (
            <>
              {hasViews && (
                <SheetOptions
                  label="View"
                  value={view}
                  onChange={onViewChange}
                  options={[
                    { value: "list", label: "List", icon: List },
                    { value: "card", label: "Grid", icon: LayoutGrid },
                  ]}
                />
              )}
              {mobileFilters}
            </>
          ) : undefined
        }
        activeFilters={mobileActiveFilters}
        onResetFilters={onResetFilters}
        hidden={mobileHidden}
      />
    );
    const sections = tabs && (
      <div className="mlc-segment" role="tablist" aria-label={tabs.label}>
        {tabs.options.map((tab) => (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={tabs.value === tab.value}
            onClick={() => tabs.onChange(tab.value)}
          >
            {tab.icon && <tab.icon size={15} aria-hidden="true" />}
            {tab.phoneLabel ?? tab.label}
            {tab.count != null && <span className="mlc-segment-count">{tab.count}</span>}
          </button>
        ))}
      </div>
    );
    const refresh = onRefresh && !disabled && <PullToRefresh onRefresh={onRefresh} />;
    if (page) {
      return (
        <>
          {refresh}
          {sections}
          {controls}
        </>
      );
    }
    return (
      <div className="list-head">
        {refresh}
        <div className="list-head-row">
          <div className="settings-section-head">
            <h3 className="settings-section-title" id={id}>{title}</h3>
            <p className="settings-section-desc">{description}</p>
          </div>
          {primary && <PrimaryButton primary={primary} phone />}
        </div>
        {sections}
        {controls}
      </div>
    );
  }

  // An app page: the title with search and the primary button, then the row of sections, filter and view toggle.
  if (page) {
    return (
      <div className="list-head">
        <div className="list-page-title-row">
          <h2 className="sop-panel-title" id={id} aria-describedby={descriptionId(id)}>{title}</h2>
          <div className="list-page-tools">
            <SearchField query={query} onQueryChange={onQueryChange} searchPlaceholder={searchPlaceholder} searchLabel={searchLabel} disabled={disabled} />
            {primary && <PrimaryButton primary={primary} />}
          </div>
        </div>
        <div className="list-page-row">
          {tabs && <Sections tabs={tabs} />}
          <div className="list-head-actions">
            {actions}
            {filters}
            {views}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="list-head">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id={id}>{title}</h3>
        <p className="settings-section-desc">{description}</p>
      </div>
      <div className={`list-head-toolbar${tabs ? " has-tabs" : ""}`}>
        <SearchField query={query} onQueryChange={onQueryChange} searchPlaceholder={searchPlaceholder} searchLabel={searchLabel} disabled={disabled} />
        {tabs && <Sections tabs={tabs} />}
        <div className="list-head-actions">
          {actions}
          {filters}
          {views}
          {primary ? <PrimaryButton primary={primary} /> : end}
        </div>
      </div>
    </div>
  );
}

/** An app page doesn't show its description; screen readers get it as the title's (`aria-describedby`). */
const descriptionId = (id: string) => `${id}-desc`;

interface ListPageProps extends ListPageHeaderProps {
  /**
   * An inline editor opened from the primary button (Memory's add and edit forms): under the header,
   * and on a phone pinned under the top bar, so it shows however far the list is scrolled.
   */
  editor?: React.ReactNode;
  /** The list, and anything else in the page's frame (dialogs, a note under the list). */
  children: React.ReactNode;
}

/**
 * A whole page of the app that lists things: Agents, SOPs, Memory. It has no top bar of its own: its
 * header sits in the centred frame the list is in (`--page-frame`) and scrolls with it, so rows and
 * cards start where the title starts.
 *
 * - **First row:** the title, set like a top bar's (`.sop-panel-title`), on the left; on the right
 *   the search field, then the primary button at the frame's edge.
 * - **Second row:** the page's sections on the left; its filter and the list/grid toggle at the right.
 * - The description isn't shown; screen readers get it as the title's description.
 *
 * The sidebar button appears over the page's left margin while the sidebar is collapsed. On a phone
 * the page keeps a top bar (menu button, title, primary action), the list refreshes when pulled down
 * and search and filters float at the bottom (MobileListControls).
 */
export function ListPage({ editor, children, ...head }: ListPageProps) {
  const isMobile = useIsMobile();
  return (
    <div className="sop-panel list-page">
      {isMobile ? (
        <div className="sop-panel-header">
          <SidebarButton />
          <h2 className="sop-panel-title" id={head.id} aria-describedby={descriptionId(head.id)}>{head.title}</h2>
          {head.primary && <PrimaryButton primary={head.primary} phone />}
        </div>
      ) : (
        <div className="list-page-menu">
          <SidebarButton />
        </div>
      )}
      {isMobile && editor}
      <div className="sop-panel-body list-page-body">
        <section className="list-page-frame" aria-labelledby={head.id}>
          <p className="mlc-sr-only" id={descriptionId(head.id)}>{head.description}</p>
          <Header {...head} page />
          {!isMobile && editor}
          {children}
        </section>
      </div>
    </div>
  );
}
