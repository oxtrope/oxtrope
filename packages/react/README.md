# Oxtrope

Oxtrope makes videos from React components: 2D primitives and three.js scenes, rendered without a browser.

## Install

Oxtrope needs a Mac with Apple Silicon, macOS 14 or newer, and Node 26.

> For now only macOS is supported. Other operating systems are planned.

```
npm install --save-exact @oxtrope/react
```

> The API still changes between 0.1.x versions; `--save-exact` keeps npm from taking a newer one by itself.

React and three.js come along with it, in versions that fit.

## A first render

This makes a four-second video: a wave of 3D blocks runs in front of a word in 2D.

Save the code as `index.tsx` in the folder where you installed Oxtrope:

```tsx
import { Group, Rect, register, Stage, Text, useFrame } from "@oxtrope/react";

const cubes = Array.from({ length: 289 }, (_, i) => ({ x: (i % 17) - 8, z: Math.floor(i / 17) - 8 }));

function Hello() {
  const turn = (useFrame() / 120) * 2 * Math.PI; // one turn in 120 frames: the video loops
  return (
    <>
      <Rect fill="#0b1020" />
      <Group x={225} y={10}>
        <Text text="Hello" font={{ size: 340, weight: 800 }} color="#ffffff" />
      </Group>
      <Stage width={1280} height={720} camera={{ position: [23, 17, 23], fov: 36 }}>
        <ambientLight intensity={0.8} />
        <directionalLight position={[4, 10, -3]} intensity={3} />
        {cubes.map(({ x, z }) => {
          const wave = Math.sin(Math.hypot(x, z) * 0.6 - turn);
          return (
            <mesh key={`${x} ${z}`} position={[x, wave - 2.5, z]}>
              <boxGeometry args={[0.85, 2.5, 0.85]} />
              <meshStandardMaterial color={`hsl(${250 + wave * 70}, 85%, 60%)`} />
            </mesh>
          );
        })}
      </Stage>
    </>
  );
}

register([
  {
    id: "Hello",
    component: Hello,
    width: 1280,
    height: 720,
    fps: 30,
    durationInFrames: 120,
  },
]);
```

Then render it. `Hello` is the `id` from `register`, and `hello.mp4` is the file you get:

```sh
npx oxtrope render index.tsx Hello hello.mp4
```

## Documentation

The documentation is at [oxtrope.dev/docs](https://oxtrope.dev/docs/). The one of the version you installed is also in `node_modules/@oxtrope/react/docs/index.md`; `npx oxtrope --help` lists the commands.

If you work with an AI agent, paste this line into its instructions, such as `AGENTS.md`:

```
Videos here are made with Oxtrope. The documentation of the installed version is at: node_modules/@oxtrope/react/docs/index.md
```

## License

Oxtrope is not open source: it is free for individuals, businesses of up to 3 people, non-profits, schools and universities under `LICENSE`, and everyone else needs a Company License, `COMPANY-LICENSE.md` (both files are in this package).
