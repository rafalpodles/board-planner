import {
  AutoScrollOptions,
  ClientRect,
  Collision,
  CollisionDetection,
  KeyboardCode,
  KeyboardCoordinateGetter,
  closestCenter,
  closestCorners,
  getFirstCollision,
  pointerWithin,
  rectIntersection,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { BUCKET_PREFIX, SKILL_PREFIX, SKILLS_BUCKET } from "./components/blocks";

// No horizontal scrolling, and a 5% band instead of dnd-kit's 20%, which covered Delivery's cards (BP-745)
export const AUTO_SCROLL: AutoScrollOptions = { threshold: { x: 0, y: 0.05 } };

type Id = string | number;

const isBucket = (id: Id) => String(id).startsWith(BUCKET_PREFIX);

/** A skill goes among the agent's skills and nowhere else, and nothing else goes there */
export function accepting<T extends { id: Id }>(active: Id, places: readonly T[]): T[] {
  const isSkill = String(active).startsWith(SKILL_PREFIX);
  return places.filter(({ id }) => (id === SKILLS_BUCKET) === isSkill);
}

function pointAt({ x, y }: { x: number; y: number }): ClientRect {
  return { top: y, bottom: y, left: x, right: x, width: 0, height: 0 };
}

/** Whether the pointer was below the middle of the card it landed on, so an insert goes after it. */
export function landsAfter(collision: Collision | null | undefined): boolean {
  return collision?.data?.after === true;
}

// In a gap between cards, the nearest card of the bucket under the pointer rather than the bucket
export const collisionDetection: CollisionDetection = (all) => {
  const args = { ...all, droppableContainers: accepting(all.active.id, all.droppableContainers) };
  const byPointer = pointerWithin(args);
  if (byPointer.length === 0) return rectIntersection(args);

  const bucket = byPointer.find((hit) => isBucket(hit.id));
  const pointer = args.pointerCoordinates;
  if (!bucket || !pointer) return byPointer;

  const cards = args.droppableContainers.filter(
    (container) => container.data.current?.sortable?.containerId === bucket.id
  );
  const onCard = byPointer.find((hit) => !isBucket(hit.id));
  const lowest = Math.max(...cards.map((card) => args.droppableRects.get(card.id)?.bottom ?? -Infinity));
  if (!onCard && pointer.y > lowest) return [bucket];

  const [nearest] = onCard
    ? [onCard]
    : closestCenter({ ...args, collisionRect: pointAt(pointer), droppableContainers: cards });
  const rect = args.droppableRects.get(nearest.id);
  const after = !!rect && pointer.y > rect.top + rect.height / 2;
  return [{ ...nearest, data: { ...nearest.data, after } }];
};

const ARROWS: string[] = [
  KeyboardCode.Down,
  KeyboardCode.Up,
  KeyboardCode.Left,
  KeyboardCode.Right,
];

/**
 * Where an arrow key moves the drag.
 *
 * `sortableKeyboardCoordinates` computes the next position from the items of a `SortableContext`.
 * A bucket entry is a `useSortable` and lives in one; a palette block is a plain `useDraggable`
 * and belongs to none, so the getter had nothing to compute from and returned nothing — dnd-kit
 * announced "Picked up draggable item new:implement" and then every arrow key did nothing at all,
 * for ever (BP-455). Composing an agent was the one thing that screen could not be made to do
 * without a mouse.
 *
 * A sortable active is handed straight back to the sortable getter, so every gesture that worked
 * before this change still runs the code that made it work. Everything else searches the droppable
 * rectangles in the direction pressed, which is what dnd-kit does for its own multiple-container
 * example.
 */
export const keyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  const { active, collisionRect, droppableRects, droppableContainers } = args.context;
  if (active?.data.current?.sortable) {
    const getEnabled = () => accepting(active.id, droppableContainers.getEnabled());
    const places = Object.assign(new Map(droppableContainers), { getEnabled }) as typeof droppableContainers;
    return sortableKeyboardCoordinates(event, { ...args, context: { ...args.context, droppableContainers: places } });
  }
  if (!ARROWS.includes(event.code)) return;
  event.preventDefault();
  if (!active || !collisionRect) return;

  const ahead = accepting(active.id, droppableContainers.getEnabled()).filter((container) => {
    const rect = droppableRects.get(container.id);
    if (!rect) return false;
    switch (event.code) {
      case KeyboardCode.Down:
        return collisionRect.top < rect.top;
      case KeyboardCode.Up:
        return collisionRect.top > rect.top;
      case KeyboardCode.Right:
        return collisionRect.left < rect.left;
      case KeyboardCode.Left:
        return collisionRect.left > rect.left;
      default:
        return false;
    }
  });

  const id = getFirstCollision(
    closestCorners({
      active,
      collisionRect,
      droppableRects,
      droppableContainers: ahead,
      pointerCoordinates: null,
    }),
    "id"
  );
  if (id == null) return;

  const rect = droppableRects.get(id);
  return rect && { x: rect.left, y: rect.top };
};
