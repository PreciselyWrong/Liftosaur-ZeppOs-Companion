/** Readable type sizes in the 480px watch design space. */
export const TYPOGRAPHY = Object.freeze({
  micro: 20,
  caption: 23,
  body: 25,
  button: 27,
  title: 30,
  value: 38,
  timer: 66,
  timedTimer: 54,
});

export const LIST_PAGE_SIZE = 3;
export const WORKOUT_PROGRESS_LAYOUT = Object.freeze({ x: 120, y: 38, width: 240, height: 4 });
export const PREPARED_TOP_BAR_LAYOUT = Object.freeze({
  y: 48,
  height: 40,
  menu: Object.freeze({ x: 100, width: 82 }),
  elapsed: Object.freeze({ x: 186, width: 96 }),
  metric: Object.freeze({ x: 286, width: 96 }),
});
export const ACTIVE_SET_ACTION_LAYOUT = Object.freeze({
  x: 84,
  width: 312,
});

// The minus button starts at x 74 and the plus button ends at x 406; the value and label box takes
// what is left between them, a gap clear of both, so a wide value can never paint over a button.
const STEPPER_MINUS_X = 74;
const STEPPER_PLUS_RIGHT = 406;
const STEPPER_VALUE_GAP = 6;

export function stepperRowLayout(rowHeight, hasLabel = true) {
  const labelHeight = hasLabel ? TYPOGRAPHY.micro + 2 : 0;
  const valueHeight = rowHeight - labelHeight;
  const valueX = STEPPER_MINUS_X + rowHeight + STEPPER_VALUE_GAP;
  const plusX = STEPPER_PLUS_RIGHT - rowHeight;
  return {
    valueHeight,
    labelHeight,
    labelOffsetY: valueHeight,
    minusX: STEPPER_MINUS_X,
    plusX,
    valueX,
    valueWidth: plusX - STEPPER_VALUE_GAP - valueX,
  };
}

// Digits and capitals of the watch font average about 0.6 em, so a text wider than its box is
// shrunk in proportion instead of running under a button.
export function fitStepperValueSize(text, width, size = TYPOGRAPHY.value, minimum = TYPOGRAPHY.micro) {
  const needed = String(text).length * 0.6 * size;
  if (needed <= width) return size;
  return Math.max(minimum, Math.floor(size * width / needed));
}
export const TIMED_SET_LAYOUT = Object.freeze({
  centerX: 240, centerY: 232, radius: 76, horizontalRadius: 84, dotSize: 12, segments: 12,
  valueX: 176, valueWidth: 128, valueY: 195, valueHeight: 74, labelY: 316, detailY: 346,
  actionY: 382, actionHeight: 40, actionX: 82, actionWidth: 152, actionGap: 12,
});
export const WORKOUT_TIMER_MODAL_LAYOUT = Object.freeze({
  panelX: 44,
  panelY: 52,
  panelWidth: 392,
  panelHeight: 382,
  panelRadius: 28,
  contentX: 64,
  contentWidth: 352,
  titleY: 72,
  stateY: 114,
  valueY: 146,
  valueHeight: 100,
  pauseX: 82,
  pauseY: 278,
  pauseWidth: 316,
  pauseHeight: 70,
  closeX: 140,
  closeY: 368,
  closeWidth: 200,
  closeHeight: 52,
});
export const OVERVIEW_PAGE_SIZE = 3;
export const READY_PREVIEW_SIZE = 2;

export function readyExercisePage(exercises = [], requestedPage = 0) {
  const totalPages = Math.max(1, Math.ceil(exercises.length / READY_PREVIEW_SIZE));
  const page = ((requestedPage % totalPages) + totalPages) % totalPages;
  const start = page * READY_PREVIEW_SIZE;

  return {
    exercises: exercises.slice(start, start + READY_PREVIEW_SIZE),
    page,
    totalPages,
  };
}

export function formatWorkoutPosition(week, dayInWeek) {
  return `Week ${week} - Day ${dayInWeek}`;
}

export function formatMarqueeText(text, threshold = 22) {
  const value = String(text ?? '').trim();
  if (value.length <= threshold) return value;
  return Array(4).fill(value).join('      ');
}

export const ACTIVE_SET_LAYOUT = Object.freeze({
  withRpe: Object.freeze({
    rowYs: Object.freeze([170, 236, 302]),
    rowHeight: 62,
    actionY: 372,
    actionHeight: 64,
  }),
  withoutRpe: Object.freeze({
    rowYs: Object.freeze([178, 260]),
    rowHeight: 72,
    actionY: 354,
    actionHeight: 76,
  }),
});

/**
 * Header band of the set and Prepare screens, above the first stepper row (y 170 with RPE). The
 * exercise image owns the top-left corner it always had on Prepare; Skip warm-up keeps that corner
 * when there is no image and otherwise moves under Info, so the image, the title, the set progress
 * and both buttons are all visible at once and no stepper row moves.
 */
export const ACTIVE_SET_HEADER_LAYOUT = Object.freeze({
  y: 88,
  skip: Object.freeze({ x: 62, width: 64, height: 38 }),
  skipUnderInfo: Object.freeze({ gap: 4, height: 36 }),
  text: Object.freeze({ x: 64, width: 282 }),
  textBesideLeft: Object.freeze({ x: 132, width: 216 }),
});

/** The white tile and the image inside it, in the header's top-left corner. */
export const ACTIVE_SET_IMAGE_TILE = Object.freeze({
  x: 62, y: ACTIVE_SET_HEADER_LAYOUT.y, w: 64, h: 64,
  inner: Object.freeze({ x: 66, y: ACTIVE_SET_HEADER_LAYOUT.y + 4, w: 56, h: 56 }),
});

export function activeSetHeaderLayout({ showsImage = false, canSkipWarmup = false, info }) {
  const { y, skip, skipUnderInfo, text, textBesideLeft } = ACTIVE_SET_HEADER_LAYOUT;
  const besideLeft = showsImage || canSkipWarmup;
  let skipRect = null;
  if (canSkipWarmup) {
    skipRect = showsImage
      ? { x: info.x, y: info.y + info.h + skipUnderInfo.gap, w: info.w, h: skipUnderInfo.height }
      : { x: skip.x, y, w: skip.width, h: skip.height };
  }
  return {
    textX: besideLeft ? textBesideLeft.x : text.x,
    textWidth: besideLeft ? textBesideLeft.width : text.width,
    image: showsImage ? ACTIVE_SET_IMAGE_TILE : null,
    skip: skipRect,
  };
}

export const EXTENSION_CLOCK_LAYOUT = Object.freeze({
  x: 150,
  y: 442,
  width: 180,
  height: 20,
  minimumActionGap: 20,
});

export function shouldShowRpe(set) {
  return Boolean(set?.logRpe) || (set?.targetRpe !== null && set?.targetRpe !== undefined);
}

export function activeSetLayout(set) {
  const showRpe = shouldShowRpe(set);
  const source = showRpe ? ACTIVE_SET_LAYOUT.withRpe : ACTIVE_SET_LAYOUT.withoutRpe;
  const keys = showRpe ? ['weight', 'reps', 'rpe'] : ['weight', 'reps'];

  return {
    showRpe,
    rowHeight: source.rowHeight,
    actionY: source.actionY,
    actionHeight: source.actionHeight,
    rows: keys.map((key, index) => ({ key, y: source.rowYs[index] })),
  };
}

// A stepper the lifter hid still shows when its set needs the value typed in: the AMRAP reps, the
// weight a set asks for, and the RPE a set logs.
const REQUIRED_STEPPER = {
  weight: (set) => Boolean(set?.askWeight),
  reps: (set) => Boolean(set?.isAmrap),
  rpe: (set) => Boolean(set?.logRpe),
};

// Rows left after hiding some steppers keep the geometry of the screen with that many rows, and a
// single row takes the middle of the free area, so nothing leaves a gap or an untappable hole.
const SINGLE_ROW_Y = 218;

export function extensionActiveSetLayout(set, hidden = {}) {
  const layout = activeSetLayout(set);
  const keys = layout.rows.map(({ key }) => key).filter((key) => !hidden[key] || REQUIRED_STEPPER[key](set));
  let shown = layout;
  if (keys.length !== layout.rows.length) {
    const source = keys.length === 3 ? ACTIVE_SET_LAYOUT.withRpe : ACTIVE_SET_LAYOUT.withoutRpe;
    const rowYs = keys.length === 1 ? [SINGLE_ROW_Y] : source.rowYs;
    shown = {
      ...layout,
      rowHeight: source.rowHeight,
      actionY: source.actionY,
      actionHeight: source.actionHeight,
      rows: keys.map((key, index) => ({ key, y: rowYs[index] })),
    };
  }
  const availableHeight =
    EXTENSION_CLOCK_LAYOUT.y - EXTENSION_CLOCK_LAYOUT.minimumActionGap - shown.actionY;

  return {
    ...shown,
    actionHeight: Math.min(shown.actionHeight, availableHeight),
  };
}

export const SET_CORRECTION_LAYOUT = Object.freeze({
  titleX: 104, titleY: 46, titleWidth: 272, titleHeight: 36,
  setX: 80, setY: 86, setWidth: 320, setHeight: 30,
  weightY: 132, repsY: 216, rowHeight: 64,
  actionY: 316, actionHeight: 64, actionWidth: 170, cancelX: 64, saveX: 246,
  errorX: 108, errorY: 386, errorWidth: 264, errorHeight: 48,
});
