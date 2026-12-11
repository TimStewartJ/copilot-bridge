import { createContext, useContext, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { DndContext, DragOverlay, PointerSensor, useDraggable, useDroppable, useSensor, useSensors, type CollisionDetection } from "@dnd-kit/core";
import { GripVertical, RotateCcw } from "lucide-react";
import { API_BASE } from "../api";
import Sheet from "../design/Sheet";
import { cx, DS } from "../design/tokens";
import { paneSource, paneTitle, type HelmPane } from "./helm-panes";

const ORDER_KEY = `bridge:helm-layout:${API_BASE}`;

export function readPaneOrder(): string[] {
  try {
    const value: unknown = JSON.parse(window.sessionStorage?.getItem(ORDER_KEY) ?? "[]");
    if (Array.isArray(value) && value.every(id => typeof id === "string")) return [...new Set<string>(value)];
    throw new Error("Invalid pane order");
  } catch (error) {
    console.warn("Cannot read Helm layout.", error);
    return [];
  }
}

export function savePaneOrder(order: string[]) {
  try {
    window.sessionStorage?.setItem(ORDER_KEY, JSON.stringify(order));
  } catch (error) {
    console.warn("Cannot save Helm layout in this tab.", error);
  }
}

const PickPane = createContext<(id: string) => void>(() => {});

// An overflow row's rectangle can extend behind other panes when the list scrolls.
const visibleSlot: CollisionDetection = ({ pointerCoordinates, droppableContainers }) => {
  if (!pointerCoordinates) return [];
  const element = document.elementFromPoint(pointerCoordinates.x, pointerCoordinates.y);
  const id = element?.closest<HTMLElement>("[data-helm-slot]")?.dataset.helmSlot;
  return id && droppableContainers.some(slot => slot.id === id) ? [{ id }] : [];
};

export function HelmReorder({ panes, swap, reset, children }: {
  panes: HelmPane[];
  swap(a: string, b: string): void;
  reset?: () => void;
  children: ReactNode;
}) {
  const [picking, setPicking] = useState<string>();
  const [moving, setMoving] = useState<{ id: string; origin?: { left: number; top: number } }>();
  const started = useRef<string[]>([]);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const source = panes.find(pane => pane.sessionId === picking);
  if (picking && !source) setPicking(undefined);
  const dragged = panes.find(pane => pane.sessionId === moving?.id);
  return (
    <PickPane.Provider value={setPicking}>
      <DndContext sensors={sensors} collisionDetection={visibleSlot}
        accessibility={{ screenReaderInstructions: { draggable: "Press Enter to choose a chat to swap with." } }}
        onDragStart={({ active, activatorEvent }) => {
          started.current = panes.map(pane => pane.sessionId);
          const id = String(active.id);
          if (activatorEvent instanceof window.PointerEvent && activatorEvent.pointerType === "mouse") {
            const target = activatorEvent.target as Element;
            // Release outside the title link even after Escape, without swallowing ordinary clicks.
            target.closest("[data-helm-bar]")?.closest("[data-helm-slot]")?.setPointerCapture(activatorEvent.pointerId);
            setMoving({ id, origin: { left: activatorEvent.clientX, top: activatorEvent.clientY } });
          } else setMoving({ id });
        }}
        onDragCancel={() => setMoving(undefined)}
        onDragEnd={({ active, over }) => {
          setMoving(undefined);
          if (!over || over.id === active.id || started.current.length !== panes.length) return;
          if (panes.every((pane, i) => pane.sessionId === started.current[i])) swap(String(active.id), String(over.id));
        }}>
        {children}
        <DragOverlay dropAnimation={null} className="pointer-events-none" style={moving?.origin}>
          {dragged && <div className={cx(DS.surface.floating, "w-max max-w-52 truncate px-3 py-2 text-sm font-medium text-text-primary", moving?.origin && "-translate-x-1/2 -translate-y-1/2")}>{paneTitle(dragged)}</div>}
        </DragOverlay>
      </DndContext>
      {source && <Sheet title="Swap places" detail={paneTitle(source)} onClose={() => setPicking(undefined)}>
        {panes.map((pane, i) => pane !== source && (
          <button type="button" key={pane.sessionId} className={DS.menu.item} onClick={() => {
            setPicking(undefined);
            swap(source.sessionId, pane.sessionId);
          }}>
            <span className={DS.text.meta}>{i + 1}</span>
            <span className="min-w-0 truncate" title={paneSource(pane)}>{paneTitle(pane)}</span>
          </button>
        ))}
        {reset && <button type="button" className={DS.menu.item} onClick={() => { setPicking(undefined); reset(); }}>
          <RotateCcw size={14} aria-hidden /> Restore automatic layout
        </button>}
      </Sheet>}
    </PickPane.Provider>
  );
}

export function HelmGrip({ pane, className, children }: {
  pane: HelmPane;
  className?: string;
  children?: (onPointerDown: (event: PointerEvent) => void) => ReactNode;
}) {
  const { grip, onMousePress } = useHelmGrip(pane, className);
  return <>{children?.(onMousePress)}{grip}</>;
}

export function useHelmGrip(pane: HelmPane, className?: string, disabled = false) {
  const pick = useContext(PickPane);
  const id = pane.sessionId;
  const drag = useDraggable({ id, disabled });
  const drop = useDroppable({ id, disabled });
  const onMousePress = (event: PointerEvent) => {
    if (event.pointerType === "mouse") drag.listeners?.onPointerDown(event);
  };
  const grip = disabled ? null : <>
    <button type="button" ref={drag.setNodeRef} {...drag.attributes} {...drag.listeners}
      data-helm-grip="" data-moving={drag.isDragging || undefined} aria-haspopup="dialog"
      aria-label={`Rearrange ${paneTitle(pane)}`} title="Drag to swap places, or click to choose a chat"
      className={cx(DS.focus, DS.button.icon.sm, "inline-flex shrink-0 cursor-grab touch-none select-none items-center justify-center text-text-muted hover:bg-bg-hover active:cursor-grabbing no-callout", className)}
      onClick={() => pick(id)}>
      <GripVertical size={16} aria-hidden />
    </button>
    <span ref={drop.setNodeRef} aria-hidden className={cx("pointer-events-none absolute inset-0 z-20 rounded-[inherit]",
      drag.isDragging ? "outline-2 -outline-offset-2 outline-text-faint" : drop.isOver && "outline-3 -outline-offset-3 outline-accent")} />
  </>;
  return { grip, onMousePress };
}
