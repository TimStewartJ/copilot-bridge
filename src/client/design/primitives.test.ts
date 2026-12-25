import { createElement, createRef, type ReactElement } from "react";
import { ToastProvider } from "../useToast";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createReactDomHarness,
  findAllByTag,
  getReactProps,
  type ReactDomHarness,
} from "../test-react-harness";
import {
  Badge,
  Button,
  ChoiceButton,
  DisclosureRow,
  FormRow,
  IconButton,
  IdentitySwatch,
  Notice,
  Section,
  SegmentedControl,
  STATUS_LABEL,
  StatusIcon,
  Switch,
} from "./primitives";
import { PRESS_BUSY_DELAY_MS } from "./press";
import { DS } from "./tokens";

describe("design primitives", () => {
  let harness: ReactDomHarness | null = null;

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
  });

  async function render(element: ReactElement) {
    harness ??= await createReactDomHarness();
    await harness.render(element);
    return harness.dom.container;
  }

  async function click(element: any) {
    await harness!.act(async () => {
      getReactProps(element)?.onClick?.({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
    });
  }

  it("forwards native refs through actions used by docs adapters and dialogs", async () => {
    const buttonRef = createRef<HTMLButtonElement>();
    const iconRef = createRef<HTMLButtonElement>();
    const container = await render(createElement("div", null,
      createElement(Button, { ref: buttonRef }, "Save"),
      createElement(IconButton, { ref: iconRef, label: "Close" }, "x"),
    ));
    const [button, icon] = findAllByTag(container, "BUTTON");
    expect(buttonRef.current).toBe(button);
    expect(getReactProps(button)?.type).toBe("button");
    expect(getReactProps(button)?.className).toContain(DS.button.variant.secondary);
    expect(iconRef.current).toBe(icon);
    expect(getReactProps(icon)?.["aria-label"]).toBe("Close");
    expect(getReactProps(icon)?.title).toBe("Close");
  });

  it("preserves state attributes on a canonical badge", async () => {
    const attributes = { tone: "warning", "aria-label": "Risk accepted", "data-focus-lifecycle": "accepted_risk" } as const;
    const container = await render(createElement(Badge, attributes, "Accepted risk"));
    const props = getReactProps(findAllByTag(container, "SPAN")[0]);
    expect(props?.["data-focus-lifecycle"]).toBe("accepted_risk");
    expect(props?.["aria-label"]).toBe("Risk accepted");
    expect(props?.className).toContain(DS.badge.tone.warning);
  });

  it("hides a redundant form label while preserving its association and reclaiming its column", async () => {
    const container = await render(createElement(FormRow, {
      label: "Agent",
      htmlFor: "agent",
      hideLabel: true,
      help: "Choose a specialist.",
      children: createElement("input", { id: "agent" }),
    }));
    const label = findAllByTag(container, "LABEL")[0];
    expect(label.textContent).toBe("Agent");
    expect(getReactProps(label)?.htmlFor).toBe(getReactProps(findAllByTag(container, "INPUT")[0])?.id);
    expect(getReactProps(label)?.className).toBe("sr-only");
    const grid = findAllByTag(container, "DIV").find((element) => getReactProps(element)?.className?.startsWith("grid "));
    expect(getReactProps(grid)?.className).not.toContain("grid-cols-");
    expect(container.textContent).toContain("Choose a specialist.");
  });

  it("reports a segmented choice once, and selects nothing when there is no value", async () => {
    const onChange = vi.fn();
    const options = [{ value: "task", label: "Task" }, { value: "ongoing", label: "Ongoing" }] as const;
    let container = await render(createElement(SegmentedControl<"task" | "ongoing">, {
      ariaLabel: "Task kind",
      options,
      value: "task",
      onChange,
    }));
    const group = findAllByTag(container, "DIV").find((element) => getReactProps(element)?.role === "group");
    expect(getReactProps(group)?.["aria-label"]).toBe("Task kind");
    let [task, ongoing] = findAllByTag(container, "BUTTON");
    expect(getReactProps(task)?.["aria-pressed"]).toBe(true);
    expect(getReactProps(ongoing)?.["aria-pressed"]).toBe(false);

    await click(task);
    expect(onChange).not.toHaveBeenCalled();
    await click(ongoing);
    expect(onChange).toHaveBeenCalledExactlyOnceWith("ongoing");

    container = await render(createElement(SegmentedControl<"task" | "ongoing">, {
      ariaLabel: "Task kind",
      options,
      value: undefined,
      onChange,
    }));
    [task, ongoing] = findAllByTag(container, "BUTTON");
    expect(getReactProps(task)?.["aria-pressed"]).toBe(false);
    expect(getReactProps(ongoing)?.["aria-pressed"]).toBe(false);
  });

  it("keeps the inherited choice inert, reports selection, and allows reaffirming only while enabled", async () => {
    const onChange = vi.fn<(value: "high") => void>();
    const onReselect = vi.fn();
    const options = [{ value: null, label: "Default" }, { value: "high", label: "High" }] as const;
    const control = (value?: "high", disabled = false) => createElement(SegmentedControl<"high">, {
      ariaLabel: "Effort", options, value, onChange, onReselect, disabled,
    });
    const container = await render(control());
    const [placeholder, high] = findAllByTag(container, "BUTTON");
    expect(getReactProps(placeholder)?.["aria-pressed"]).toBe(true);
    expect(getReactProps(placeholder)?.disabled).toBe(true);
    await click(placeholder);
    expect(onChange).not.toHaveBeenCalled();
    await click(high);
    expect(onChange).toHaveBeenCalledExactlyOnceWith("high");

    const selected = onChange.mock.calls[0]![0];
    await render(control(selected));
    await click(high);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onReselect).toHaveBeenCalledExactlyOnceWith("high");
    await render(control(selected, true));
    await click(high);
    expect(onReselect).toHaveBeenCalledTimes(1);
  });

  it("marks a choice as pressed only when it holds a state", async () => {
    const container = await render(createElement("div", null,
      createElement(ChoiceButton, { selected: true }, "Yes"),
      createElement(ChoiceButton, null, "Answer"),
    ));
    const [selected, stateless] = findAllByTag(container, "BUTTON");
    expect(getReactProps(selected)?.["aria-pressed"]).toBe(true);
    expect(getReactProps(stateless)?.["aria-pressed"]).toBeUndefined();
  });

  it("keeps a disclosure closed until it is opened, and ties the row to what it opened", async () => {
    const onToggle = vi.fn();
    const container = await render(createElement(DisclosureRow, { label: "Skill loaded", detail: "personal", onToggle }, "Instructions"));
    const row = findAllByTag(container, "BUTTON")[0];
    expect(getReactProps(row)?.["aria-expanded"]).toBe(false);
    expect(container.textContent).not.toContain("Instructions");

    await click(row);
    const opened = findAllByTag(container, "BUTTON")[0];
    expect(getReactProps(opened)?.["aria-expanded"]).toBe(true);
    expect(container.textContent).toContain("Instructions");
    const content = findAllByTag(container, "DIV").find((element) => (
      getReactProps(element)?.id === getReactProps(opened)?.["aria-controls"]
    ));
    expect(content?.textContent).toBe("Instructions");
    expect(onToggle).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("shows a disclosure with nothing to open as a plain line", async () => {
    const container = await render(createElement(DisclosureRow, { label: "Read file", disabled: true, defaultExpanded: true }, "Hidden"));
    const row = findAllByTag(container, "BUTTON")[0];
    expect(getReactProps(row)?.disabled).toBe(true);
    expect(getReactProps(row)?.["aria-expanded"]).toBeUndefined();
    expect(container.textContent).not.toContain("Hidden");
  });

  it("leaves a controlled disclosure to its owner", async () => {
    const onToggle = vi.fn();
    const container = await render(createElement(DisclosureRow, { label: "Worked for 2m", expanded: false, onToggle }, "Steps"));
    await click(findAllByTag(container, "BUTTON")[0]);
    expect(onToggle).toHaveBeenCalledExactlyOnceWith(true);
    expect(container.textContent).not.toContain("Steps");
  });

  it("labels a section for assistive tech and draws no box around it", async () => {
    const container = await render(createElement(Section, { label: "Sessions", count: 13, children: "rows" }));
    const section = findAllByTag(container, "SECTION")[0];
    const heading = findAllByTag(container, "H3")[0];
    expect(getReactProps(section)?.["aria-labelledby"]).toBe(getReactProps(heading)?.id);
    expect(heading.textContent).toBe("Sessions13");
    expect(getReactProps(section)?.className ?? "").not.toContain("border");
  });

  it("interrupts a screen reader for a failure and not for anything else", async () => {
    const container = await render(createElement("div", null,
      createElement(Notice, { tone: "danger" }, "Run failed"),
      createElement(Notice, { tone: "warning" }, "Interrupted"),
    ));
    const roles = findAllByTag(container, "DIV").map((element) => getReactProps(element)?.role).filter(Boolean);
    expect(roles).toEqual(["alert", "status"]);
  });

  it("draws a distinct glyph for every status and names it to assistive technology", async () => {
    const kinds = Object.keys(DS.status.tone) as Array<keyof typeof DS.status.tone>;
    const container = await render(createElement("div", null,
      ...kinds.map((kind) => createElement(StatusIcon, { key: kind, kind })),
    ));
    const icons = findAllByTag(container, "SPAN").filter((element) => element.getAttribute("data-status"));
    expect(icons.map((icon) => icon.getAttribute("data-status"))).toEqual(kinds);
    for (const icon of icons) {
      const kind = icon.getAttribute("data-status") as keyof typeof DS.status.tone;
      expect(icon.getAttribute("role")).toBe("img");
      expect(icon.getAttribute("aria-label")).toBe(STATUS_LABEL[kind]);
      expect(getReactProps(icon)?.className).toContain(DS.status.tone[kind]);
    }
    const unreadWorking = icons.find((icon) => icon.getAttribute("data-status") === "unread-working");
    expect(getReactProps(findAllByTag(unreadWorking, "svg")[0])?.className).toContain("motion-reduce:animate-none");
    const shapes = icons.map((icon) => JSON.stringify(
      [...findAllByTag(icon, "circle"), ...findAllByTag(icon, "path")].map((shape) => {
        const { d, r, cx, cy, fill } = getReactProps(shape) ?? {};
        return { d, r, cx, cy, fill };
      }),
    ));
    expect(new Set(shapes).size).toBe(kinds.length);
  });

  it("hides a decorative status and stops the working spinner under reduced motion", async () => {
    const container = await render(createElement(StatusIcon, { kind: "working", decorative: true, label: "Ignored" }));
    const icon = findAllByTag(container, "SPAN")[0];
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(icon.getAttribute("aria-label")).toBeNull();
    expect(getReactProps(findAllByTag(icon, "svg")[0])?.className).toContain("motion-reduce:animate-none");
  });

  it("draws identity as a square swatch and falls back to slate", async () => {
    const container = await render(createElement("div", null,
      createElement(IdentitySwatch, { color: "rose" }),
      createElement(IdentitySwatch, { color: "not-a-colour" }),
    ));
    const [rose, unknown] = findAllByTag(container, "SPAN");
    expect(getReactProps(rose)?.className).toContain("bg-identity-rose");
    expect(getReactProps(rose)?.className).not.toContain("rounded-full");
    expect(unknown.getAttribute("data-identity")).toBe("slate");
    expect(rose.getAttribute("aria-hidden")).toBe("true");
  });

  it("ignores a second press while the first works, shows a spinner once it is slow, and says it failed", async () => {
    vi.useFakeTimers();
    let fail!: (error: Error) => void;
    const save = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    const container = await render(createElement(ToastProvider, null, createElement(Button, { onClick: save }, "Save")));
    const button = () => findAllByTag(container, "BUTTON")[0];
    const wait = (ms: number) => harness!.act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    await click(button());
    await click(button());
    expect(save).toHaveBeenCalledTimes(1);
    await wait(PRESS_BUSY_DELAY_MS - 1);
    expect(getReactProps(button())?.["aria-busy"]).toBeUndefined();
    await wait(1);
    expect(getReactProps(button())?.["aria-busy"]).toBe(true);
    expect(button().textContent).toBe("Save");

    await harness!.act(async () => { fail(new Error("Server unreachable")); });
    expect(getReactProps(button())?.["aria-busy"]).toBeUndefined();
    const alert = findAllByTag(container, "DIV").find((element) => element.getAttribute("role") === "alert");
    expect(alert?.textContent).toContain("Server unreachable");
    await click(button());
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("keeps the spinner until both a returned promise and `busy` have ended", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const onClick = () => new Promise<void>((resolve) => { finish = resolve; });
    const container = await render(createElement(Button, { onClick }, "Save"));
    const isBusy = () => getReactProps(findAllByTag(container, "BUTTON")[0])?.["aria-busy"] === true;
    await click(findAllByTag(container, "BUTTON")[0]);
    await render(createElement(Button, { onClick, busy: true }, "Save"));
    await harness!.act(async () => { await vi.advanceTimersByTimeAsync(PRESS_BUSY_DELAY_MS); });
    await render(createElement(Button, { onClick }, "Save"));
    expect(isBusy()).toBe(true);
    await harness!.act(async () => { finish(); });
    expect(isBusy()).toBe(false);
  });

  it("shows a picked value while it saves and goes back when the save fails", async () => {
    let fail!: (error: Error) => void;
    const container = await render(createElement(Switch, {
      checked: false, onChange: () => new Promise<void>((_resolve, reject) => { fail = reject; }), "aria-label": "Schedule",
    }));
    const input = () => getReactProps(findAllByTag(container, "INPUT")[0])!;
    await harness!.act(async () => { input().onChange({ target: { checked: true } }); });
    expect(input().checked).toBe(true);
    await harness!.act(async () => { fail(new Error("Not saved")); });
    expect(input().checked).toBe(false);
  });
});
