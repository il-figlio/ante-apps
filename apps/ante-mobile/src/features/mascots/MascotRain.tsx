import { Accelerometer } from "expo-sensors";
import { memo, useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useFrameCallback,
  useReducedMotion,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";

import type { AnteIdentity } from "@ante/identity";

import { step, screenGravity, type Body } from "./mascotPhysics";
import { AnteMascot } from "./AnteMascot";
import { rainIdentity } from "./rainIdentity";

const COUNT = 8;
const SIZE = { min: 26, max: 36 };
/** The mascot fills about 14 × 10 of its 16-unit grid; the circle hugs the body. */
const RADIUS = 0.4;
/** Seconds over which they are let go, one by one. */
const DROP_SPREAD = 2.6;
/** Milliseconds between readings; the world steps with the frames between them. */
const SENSOR_INTERVAL = 16;

type Mascot = { id: string; identity: AnteIdentity; size: number };

const random = (min: number, max: number) => min + Math.random() * (max - min);

/** The cast, and where each starts above the screen, mixed afresh each time. */
function cast(width: number) {
  const mascots: Mascot[] = [];
  const bodies: Body[] = [];
  for (let i = 0; i < COUNT; i++) {
    const size = Math.round(random(SIZE.min, SIZE.max));
    const radius = size * RADIUS;
    mascots.push({
      id: `rain-${i}`,
      identity: rainIdentity(),
      size,
    });
    bodies.push({
      x: random(radius, width - radius),
      y: -size - random(0, 120),
      vx: random(-60, 60),
      vy: random(0, 200),
      angle: random(-0.6, 0.6),
      spin: random(-3, 3),
      radius,
      // Uneven: bunched toward the start, with stragglers.
      dropAt: DROP_SPREAD * Math.random() ** 1.6,
      dropped: false,
      entered: false,
    });
  }
  return { mascots, bodies };
}

/** The artwork's bounds are the walls of the simulation, even on a scrolling page. */
export function MascotRain() {
  const reduceMotion = useReducedMotion();
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  if (reduceMotion) return null;
  return (
    <View pointerEvents="none" style={styles.field} onLayout={({ nativeEvent: { layout } }) => setBounds(layout)}>
      {bounds.width > 0 && bounds.height > 0 ? <Rain {...bounds} /> : null}
    </View>
  );
}

function Rain({ width, height }: { width: number; height: number }) {
  const [{ mascots, bodies: start }] = useState(() => cast(width));
  const bodies = useSharedValue(start);
  // Straight down until the accelerometer says otherwise, as in the simulator.
  const gravity = useSharedValue({ x: 0, y: 1 });
  const time = useSharedValue(0);

  useEffect(() => {
    let subscription: { remove: () => void } | null = null;
    let cancelled = false;
    void Accelerometer.isAvailableAsync().then((available) => {
      if (!available || cancelled) return;
      Accelerometer.setUpdateInterval(SENSOR_INTERVAL);
      subscription = Accelerometer.addListener(({ x, y }) => {
        gravity.set(screenGravity(x, y));
      });
    });
    return () => {
      cancelled = true;
      subscription?.remove();
    };
  }, [gravity]);

  useFrameCallback(({ timeSincePreviousFrame }) => {
    // Keep contacts stable after a stall.
    const dt = Math.min((timeSincePreviousFrame ?? 16) / 1000, 1 / 30);
    time.set(time.get() + dt);
    const now = time.get();
    // Deflect the small sprites around the central Ante's face.
    const world = [{ x: width / 2 - 90, y: height - 178, width: 180, height: 130, radius: 60 }];
    const pull = gravity.get();
    bodies.modify((list) => {
      "worklet";
      step(list, world, pull, width, height - 6, dt, now);
      return list;
    });
  });

  return (
    <>
      {mascots.map((mascot, index) => (
        <Falling key={index} index={index} mascot={mascot} bodies={bodies} />
      ))}
    </>
  );
}

function Falling({
  index,
  mascot,
  bodies,
}: {
  index: number;
  mascot: Mascot;
  bodies: SharedValue<Body[]>;
}) {
  const half = mascot.size / 2;
  const style = useAnimatedStyle(() => {
    const body = bodies.get()[index];
    return {
      transform: [
        { translateX: body.x - half },
        { translateY: body.y - half },
        { rotate: `${body.angle}rad` },
      ],
    };
  });
  return (
    <Animated.View style={[styles.mascot, { width: mascot.size, height: mascot.size }, style]}>
      <Sprite {...mascot} />
    </Animated.View>
  );
}

/** Drawn once and kept as a bitmap, as it only ever moves and turns. */
const Sprite = memo(function Sprite({ id, identity, size }: Mascot) {
  return (
    <View shouldRasterizeIOS renderToHardwareTextureAndroid>
      <AnteMascot ante={{ id, color: identity.color, identity }} size={size} still />
    </View>
  );
});

const styles = StyleSheet.create({
  field: { ...StyleSheet.absoluteFill, overflow: "hidden" },
  mascot: {
    position: "absolute",
    left: 0,
    top: 0,
  },
});
