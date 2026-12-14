import { useEffect, useRef, useState } from "react";
import { IconAuto, IconBuild, IconChevron } from "../components/icons.js";
import {
  AnchoredPanel,
  Badge,
  Banner,
  Button,
  ToolbarButton,
  Chip,
  ContextRing,
  CountPill,
  Drawer,
  EmptyState,
  IconButton,
  Input,
  InputControl,
  Modal,
  RunningStack,
  Popover,
  Menu,
  MenuItem,
  MenuRow,
  MenuSurface,
  MenuSeparator,
  SearchInput,
  SegmentedControl,
  SegmentGroup,
  SegmentButton,
  Select,
  SelectControl,
  Checkbox,
  ChoiceControl,
  RadioGroup,
  Switch,
  Textarea,
  TextareaControl,
  Toast,
  ToastStack,
  ToolCard,
  IconAccent,
  IconClose,
  IconSearch,
} from "../index.js";
import type { AccessMode } from "../index.js";

const accents = ["current", "gold", "indigo", "teal", "ember"] as const;
type Theme = "dark" | "light";

function Row({ label, children }: { label: string; children: React.ReactNode }): React.ReactElement {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: "var(--sp-3)", flexWrap: "wrap" }}>
      <span
        style={{
          fontSize: "var(--fs-2xs)",
          color: "var(--text-3)",
          minWidth: 120,
          fontFamily: "var(--font-mono)",
        }}
      >
        {label}
      </span>
      {children}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }): React.ReactElement {
  return (
    <section style={{ display: "flex", flexDirection: "column", gap: "var(--sp-3)" }}>
      <h2
        style={{
          margin: 0,
          fontSize: "var(--fs-sm)",
          fontWeight: 600,
          color: "var(--text-2)",
          borderTop: "1px solid var(--border)",
          paddingTop: "var(--sp-4)",
        }}
      >
        {title}
      </h2>
      {children}
    </section>
  );
}

const peekItems = (n: number, withDetail = false) =>
  Array.from({ length: n }, (_, i) => ({
    key: `row-${i}`,
    icon: i % 2 === 0 ? <IconAuto size={14} /> : <IconBuild size={14} />,
    typeLabel: i % 2 === 0 ? "Bash" : "general-purpose",
    title: i % 2 === 0 ? `npm run dev ${i + 1}` : `Explore the repository ${i + 1}`,
    meta: `${(i + 1) * 12}s`,
    detail: withDetail ? "turn 3 · 12 tools" : undefined,
    activatable: i !== 1,
  }));

/** Static rows plus a stack whose fold flag the demo owns, like a real parent would. */
function RunningStackDemo(): React.ReactElement {
  const [folded, setFolded] = useState(false);
  const noop = () => undefined;
  return (
    <>
      <Row label="one row">
        <div style={{ height: "4rem", width: "100%", maxWidth: "26rem" }}><RunningStack items={peekItems(1)} collapsed={false} onCollapsedChange={noop} /></div>
      </Row>
      <Row label="five rows (+2 running; hover or focus a row to open)">
        <div style={{ height: "5rem", width: "100%", maxWidth: "26rem" }}><RunningStack items={peekItems(5)} collapsed={false} onCollapsedChange={noop} /></div>
      </Row>
      <Row label="with a detail line">
        <div style={{ height: "4rem", width: "100%", maxWidth: "26rem" }}><RunningStack items={peekItems(2, true)} collapsed={false} onCollapsedChange={noop} /></div>
      </Row>
      <Row label="long detail (the last three lines show)">
        <div style={{ height: "4rem", width: "100%", maxWidth: "26rem" }}>
          <RunningStack
            items={[{ ...peekItems(1)[0]!, detail: ["Installing dependencies", "Compiling 212 modules", "Compiling 480 modules", "Running 64 tests", "Running 128 tests", "All 212 tests passed"].join("\n") }]}
            collapsed={false}
            onCollapsedChange={noop}
          />
        </div>
      </Row>
      <Row label="folded (Hide / chip)">
        <div style={{ height: "4rem", width: "100%", maxWidth: "26rem" }}><RunningStack items={peekItems(3)} collapsed={folded} onCollapsedChange={setFolded} /></div>
      </Row>
    </>
  );
}

export function Gallery(): React.ReactElement {
  const popTrigger = useRef<HTMLButtonElement>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const panelAnchor = useRef<HTMLSpanElement>(null);
  const [accent, setAccent] = useState<string>("current");
  const [theme, setTheme] = useState<Theme>("dark");
  const [density, setDensity] = useState<"comfortable" | "compact">("comfortable");

  const [switchOn, setSwitchOn] = useState(true);
  const [checkboxOn, setCheckboxOn] = useState(true);
  const [checkboxMixed, setCheckboxMixed] = useState(false);
  const [radioValue, setRadioValue] = useState("light");
  const [segSingle, setSegSingle] = useState<"all" | "chat" | "code">("all");
  const [segMulti, setSegMulti] = useState<string[]>(["low"]);
  const [mode, setMode] = useState<AccessMode>("edit");
  const [toolOpen, setToolOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [smallModalOpen, setSmallModalOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [popOpen, setPopOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [inputValue, setInputValue] = useState("");
  const [selectValue, setSelectValue] = useState("auto");
  const [textValue, setTextValue] = useState("");

  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  useEffect(() => { if (accent === "current") delete document.documentElement.dataset.accent; else document.documentElement.dataset.accent = accent; }, [accent]);
  useEffect(() => { document.documentElement.dataset.density = density; }, [density]);
  return (
    <div
      className="ak-root ak-gallery"
      data-theme={theme}
      data-density={density}
      style={{ height: "100vh", overflow: "auto", boxSizing: "border-box", color: "var(--text-1)", background: "var(--bg-app)", padding: "var(--sp-6)" }}
    >
      <div style={{ maxWidth: 960, margin: "0 auto", display: "flex", flexDirection: "column", gap: "var(--sp-5)" }}>
        <header style={{ display: "flex", alignItems: "center", gap: "var(--sp-3)" }}>
          <h1 style={{ margin: 0, fontSize: "var(--fs-xl)", fontWeight: 600, letterSpacing: "var(--track-tight)" }}>
            AnyCode UI-kit
          </h1>
          <span style={{ flex: 1 }} />
          <Select label="Accent" value={accent} onChange={e => setAccent(e.target.value)} options={accents.map(value => ({value, label:value}))} />
          <SegmentedControl
            label="Theme"
            options={[
              { value: "dark", label: "dark" },
              { value: "light", label: "light" },
            ]}
            value={theme}
            onChange={(v) => setTheme(v as Theme)}
          />
          <SegmentedControl
            label="Density"
            options={[
              { value: "comfortable", label: "comfortable" },
              { value: "compact", label: "compact" },
            ]}
            value={density}
            onChange={(v) => setDensity(v as "comfortable" | "compact")}
          />
        </header>

        <Section title="Button">
          <Row label="Toolbar">
            <ToolbarButton aria-label="Build" aria-pressed={true}><IconBuild /></ToolbarButton>
            <ToolbarButton variant="selector">Model <IconChevron /></ToolbarButton>
            <ToolbarButton variant="send" disabled aria-label="Send"><IconAuto /></ToolbarButton>
            <ToolbarButton variant="stop" aria-label="Stop"><IconClose /></ToolbarButton>
            <TextareaControl embedded aria-label="Draft" placeholder="Draft" />
          </Row>
          <Row label="variants">
            <Button variant="primary">Primary</Button>
            <Button variant="secondary">Secondary</Button>
            <Button variant="ghost">Ghost</Button>
            <Button variant="danger">Danger</Button>
          </Row>
          <Row label="sizes">
            <Button variant="primary" size="sm">sm</Button>
            <Button variant="primary" size="md">md</Button>
            <Button variant="primary" size="lg">lg</Button>
          </Row>
          <Row label="states">
            <Button variant="secondary" disabled>disabled</Button>
            <Button variant="primary" loading>loading</Button>
            <Button variant="secondary" disabled={false}>default</Button>
          </Row>
        </Section>

        <Section title="Button states">
          <Row label="leading icon">
            <Button variant="primary" leadingIcon={<IconSearch size={14} />}>Search</Button>
            <Button variant="secondary" leadingIcon={<IconSearch size={14} />}>Search</Button>
          </Row>
          <Row label="focus / active">
            <Button variant="primary">Focus me</Button>
            <Button variant="danger" disabled>Danger disabled</Button>
          </Row>
        </Section>

        <Section title="IconButton / Chip">
          <Row label="iconbutton">
            <IconButton label="Search" icon={<IconSearch size={14} />} />
            <IconButton label="Close" icon={<IconClose size={14} />} />
            <IconButton label="Selected" icon={<IconAccent size={14} />} pressed />
            <IconButton label="Disabled" icon={<IconSearch size={14} />} disabled />
          </Row>
          <Row label="modes">
            {(["plan", "build", "edit", "auto", "yolo"] as AccessMode[]).map((m) => (
              <Chip key={m} mode={m} onClick={() => setMode(m)} aria-pressed={mode === m} />
            ))}
            <Chip label="neutral" />
            <Chip label="selected" selected />
            <Chip label="disabled" disabled />
            <Chip mode="yolo" selected />
          </Row>
          <Row label="compact mode chip">
            {(["plan", "build", "auto", "yolo"] as AccessMode[]).map((m) => (
              <Chip key={m} mode={m} compact>
                <span>{m}</span>
                <IconChevron size={12} />
              </Chip>
            ))}
          </Row>
        </Section>

        <Section title="RunningStack">
          <RunningStackDemo />
        </Section>

        <Section title="CountPill">
          <Row label="one group">
            <CountPill items={[{ id: "a", icon: <IconBuild size={12} />, count: 2 }]} title="2 agents" />
          </Row>
          <Row label="two groups">
            <CountPill
              items={[
                { id: "a", icon: <IconBuild size={12} />, count: 2 },
                { id: "b", icon: <IconAuto size={12} />, count: 1 },
              ]}
              title="2 agents, 1 command"
            />
          </Row>
          <Row label="busy (rotating ring)">
            <CountPill items={[{ id: "a", icon: <IconBuild size={12} />, count: 1 }, { id: "b", icon: <IconAuto size={12} />, count: 12 }]} busy />
          </Row>
          <Row label="zero groups are hidden">
            <CountPill items={[{ id: "a", icon: <IconBuild size={12} />, count: 0 }, { id: "b", icon: <IconAuto size={12} />, count: 3 }]} busy />
          </Row>
        </Section>

        <Section title="Badge">
          <Row label="statuses">
            <Badge status="success" label="Ready" />
            <Badge status="accent" label="Running" />
            <Badge status="warning" label="Needs credential" />
            <Badge status="danger" label="Denied" />
            <Badge status="info" label="Information" />
            <Badge status="neutral" label="Idle" />
          </Row>
          <Row label="legacy">
            <Badge status="ok" label="Ready (ok)" />
            <Badge status="run" label="Running (run)" />
            <Badge status="warn" label="Warn (warn)" />
            <Badge status="bad" label="Bad (bad)" />
          </Row>
        </Section>

        <Section title="Input / Select / Textarea / Search">
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(240px,1fr))", gap: "var(--sp-4)" }}>
            <Input
              label="Model"
              placeholder="gpt-5-codex"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
            />
            <Input label="Compact input" size="sm" />
            <Select label="Compact select" size="sm" options={[{ value: "auto", label: "Auto" }]} />
            <Input label="With error" error="Key is required" defaultValue="" />
            <Input label="Disabled" disabled defaultValue="locked" />
            <Input label="Read only" readOnly defaultValue="fixed" />
            <Input label="Required" required defaultValue="" hint="Needed to sign requests" />
            <Input label="With hint" hint="Use the short name" defaultValue="" />
            <Select
              label="Pricing"
              value={selectValue}
              onChange={(e) => setSelectValue(e.target.value)}
              options={[
                { value: "auto", label: "Auto" },
                { value: "input", label: "Per input token" },
                { value: "output", label: "Per output token" },
              ]}
            />
            <Textarea
              label="Commit message"
              value={textValue}
              onChange={(e) => setTextValue(e.target.value)}
              placeholder="Describe the change…"
            />
            <SearchInput label="Search sessions" value={search} onValueChange={setSearch} />
            <div className="ak-field">
              <label className="ak-field__label" htmlFor="gallery-control-input">
                External label · InputControl
              </label>
              <InputControl id="gallery-control-input" placeholder="Labelled outside the control" />
            </div>
            <div className="ak-field">
              <label className="ak-field__label" htmlFor="gallery-control-select">
                External label · SelectControl
              </label>
              <SelectControl id="gallery-control-select" defaultValue="auto">
                <optgroup label="Automatic">
                  <option value="auto">Auto</option>
                </optgroup>
                <optgroup label="Manual">
                  <option value="input">Per input token</option>
                  <option value="output">Per output token</option>
                </optgroup>
              </SelectControl>
            </div>
            <div className="ak-field">
              <label className="ak-field__label" htmlFor="gallery-control-textarea">
                External label · TextareaControl
              </label>
              <TextareaControl
                id="gallery-control-textarea"
                mono
                tall
                placeholder="Labelled outside the control"
              />
            </div>
          </div>
        </Section>

        <Section title="Switch / SegmentedControl">
          <Row label="Controlled">
            <SegmentGroup aria-label="View mode">
              <SegmentButton aria-pressed={true}>Rendered</SegmentButton>
              <SegmentButton aria-pressed={false} disabled>Source</SegmentButton>
            </SegmentGroup>
          </Row>
          <Row label="switch">
            <Switch checked={switchOn} onCheckedChange={setSwitchOn} label="Auto-update" description="Check for updates automatically." />
            <Switch checked={false} onCheckedChange={() => undefined} label="Off" />
            <Switch checked={false} onCheckedChange={() => undefined} label="Disabled" disabled />
          </Row>
          <Row label="single">
            <SegmentedControl
              label="Scope"
              options={[
                { value: "all", label: "all" },
                { value: "chat", label: "chat" },
                { value: "code", label: "code" },
              ]}
              value={segSingle}
              onChange={setSegSingle}
            />
          </Row>
          <Row label="multi">
            <SegmentedControl
              label="Effort"
              multiple
              options={[
                { value: "low", label: "low" },
                { value: "med", label: "medium" },
                { value: "high", label: "high" },
              ]}
              value={segMulti}
              onChange={setSegMulti}
            />
          </Row>
        </Section>

        <Section title="Choice (Checkbox / RadioGroup)">
          <Row label="checkbox">
            <Checkbox label="Auto-update" checked={checkboxOn} onCheckedChange={setCheckboxOn} />
            <Checkbox label="Unchecked" checked={false} onCheckedChange={() => undefined} />
            <Checkbox label="Indeterminate" indeterminate checked={checkboxMixed} onCheckedChange={setCheckboxMixed} />
            <Checkbox label="Disabled" disabled />
          </Row>
          <Row label="control">
            <label style={{ display: "inline-flex", alignItems: "center", gap: "var(--sp-1)" }}>
              <ChoiceControl type="checkbox" checked={checkboxOn} onChange={event => setCheckboxOn(event.target.checked)} />
              External label
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "var(--sp-1)" }}>
              <ChoiceControl type="radio" name="gallery-choice-control" value="light" checked={radioValue === "light"} onChange={() => setRadioValue("light")} />
              External radio
            </label>
          </Row>
          <RadioGroup
            label="Theme"
            options={[
              { value: "light", label: "light" },
              { value: "dark", label: "dark" },
              { value: "system", label: "system", disabled: true },
            ]}
            value={radioValue}
            onValueChange={setRadioValue}
          />
        </Section>

        <Section title="ToolCard">
          <ToolCard
            name="read_file"
            summary="src/tokens.css"
            expanded={toolOpen}
            onExpandedChange={setToolOpen}
            aside={<Badge status={toolOpen ? "run" : "ok"} label={toolOpen ? "expanded" : "collapsed"} />}
            body={"Token-backed tool output"}
          />
        </Section>

        <Section title="Banner / EmptyState / ContextRing">
          <Banner tone="info" title="Heads up">Composer popovers use position: fixed.</Banner>
          <Banner tone="success" title="Saved">The session was stored.</Banner>
          <Banner tone="warning" title="Credential missing">Provider “acme” needs an API key.</Banner>
          <Banner tone="danger" title="Failed">The session could not be restored.</Banner>
          <Banner tone="info" title="Dismissible" action={<Button variant="ghost">Reload</Button>} closable onDismiss={() => undefined}>
            This notice can be closed.
          </Banner>
          <Row label="ring">
            <ContextRing value={0.42} label="42% of context used" />
            <ContextRing value={0.78} tone="warn" label="78% of context used" />
            <ContextRing value={0.95} tone="bad" label="95% of context used" />
          </Row>
          <Row label="ring sizes">
            <ContextRing value={0.42} size={14} label="42% of context used, 14px" />
            <ContextRing value={0.42} label="42% of context used, 20px" />
            <ContextRing value={0.42} size={28} label="42% of context used, 28px" />
          </Row>
          <Row label="ring · inline decorative">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-3)" }}>
              <ContextRing value={0.42} size={14} tone="inherit" decorative />42% ctx
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--warning)" }}>
              <ContextRing value={0.78} size={14} tone="inherit" decorative />78% ctx
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--danger)" }}>
              <ContextRing value={0.95} size={14} tone="inherit" decorative />95% ctx
            </span>
          </Row>
          <EmptyState
            title="No sessions yet"
            description="Start a session to see your conversations here."
            action={<Button variant="primary">New session</Button>}
          />
          <EmptyState
            headingLevel={4}
            title="No MCP servers configured yet"
            description="Add a server to see it here."
          />
          <Row label="inline">
            <EmptyState inline title="No MCP servers configured yet." />
            <EmptyState inline title="No matching shortcuts." description="Try another query." />
          </Row>
        </Section>

        <Section title="Overlays">
          <Row label="open">
            <Button variant="secondary" onClick={() => setModalOpen(true)}>Open modal</Button>
            <Button variant="secondary" onClick={() => setDrawerOpen(true)}>Open drawer</Button>
            <span ref={node => { popTrigger.current = node?.querySelector("button") ?? null; }}><Button variant="secondary" onClick={() => setPopOpen((v) => !v)}>Toggle popover</Button></span>
            <span ref={panelAnchor}><Button variant="secondary" onClick={() => setPanelOpen((v) => !v)}>Toggle panel</Button></span>
            <Menu label="Menu" heading="Actions">
              <MenuItem label="plan" description="read only" onSelect={() => undefined} />
              <MenuItem label="build" description="write" checkable selected onSelect={() => undefined} />
              <MenuSeparator />
              <MenuItem label="yolo" description="no prompts" disabled onSelect={() => undefined} />
            </Menu>
          </Row>
          <Row label="Controlled rows">
            <MenuSurface aria-label="View options">
              <MenuRow role="menuitemradio" aria-checked={true}>Current view</MenuRow>
              <MenuRow role="menuitemcheckbox" aria-checked={false} disabled>Show details</MenuRow>
            </MenuSurface>
          </Row>
          <AnchoredPanel open={panelOpen} onClose={() => setPanelOpen(false)} anchorRef={panelAnchor} title="Background tasks" align="start">
            <p style={{ margin: 0 }}>Anchored panel: a non-modal dialog attached to its trigger.</p>
          </AnchoredPanel>
          {popOpen ? (
            <Popover
              triggerRef={popTrigger}
              open={popOpen}
              onClose={() => setPopOpen(false)}
              position={{ x: 40, y: 200 }}
              heading="Access mode"
            >
              <MenuItem label="plan" description="read only" onSelect={() => setPopOpen(false)} />
              <MenuItem label="build" description="write" checkable selected onSelect={() => setPopOpen(false)} />
              <MenuItem label="auto" description="ask" onSelect={() => setPopOpen(false)} />
              <MenuSeparator />
              <MenuItem label="yolo" description="no prompts" onSelect={() => setPopOpen(false)} />
            </Popover>
          ) : null}
        </Section>

        <Section title="Toast">
          <Row label="toasts">
            <Toast status="ok" message="Saved" onDismiss={() => undefined} />
            <Toast status="success" message="Saved (success alias)" onDismiss={() => undefined} />
            <Toast status="warn" message="Key expired" assertive onDismiss={() => undefined} />
            <Toast status="warning" message="Key expired (warning alias)" onDismiss={() => undefined} />
            <Toast status="bad" message="Connection lost" onDismiss={() => undefined} />
            <Toast status="error" message="Connection lost (error alias)" onDismiss={() => undefined} />
            <Toast status="info" message="Update available" action={{ label: "Reload", onClick: () => undefined }} />
            <Toast status="info" message="Auto-closing in 4s" duration={4000} onAutoHide={() => undefined} />
            {/* Notice stacks keep their own a11y name and unmount on the exit
                keyframe: the root reports its animation name. */}
            <Toast
              status="warn"
              message="Cannot compact while this session is busy"
              dismissLabel="Dismiss notice"
              onDismiss={() => undefined}
              onAnimationEnd={() => undefined}
            />
          </Row>
        </Section>
      </div>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Confirm run"
        subtitle="The agent will modify files in this workspace."
        headerExtra={<Badge status="warn" label="needs review" />}
        footer={
          <>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => setModalOpen(false)}>Run</Button>
          </>
        }
      >
        <Banner tone="warn">Press Esc to close — focus is trapped inside the dialog.</Banner>
      </Modal>

      <Modal
        open={smallModalOpen}
        onClose={() => setSmallModalOpen(false)}
        title="Small dialog"
        size="sm"
        footer={<Button variant="primary" onClick={() => setSmallModalOpen(false)}>Ok</Button>}
      >
        <p>Short confirmation with the sm size.</p>
      </Modal>

      <Drawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title="Connection"
        subtitle="Provider settings"
        footer={<Button variant="primary" onClick={() => setDrawerOpen(false)}>Done</Button>}
      >
        <Input label="Name" defaultValue="acme" />
        <Select
          label="Kind"
          defaultValue="openai"
          options={[
            { value: "openai", label: "OpenAI" },
            { value: "anthropic", label: "Anthropic" },
          ]}
        />
      </Drawer>

      <ToastStack>
        <Toast status="ok" message="Session started" onDismiss={() => undefined} />
      </ToastStack>
    </div>
  );
}
