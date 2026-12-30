<h1 align="center"><img src=".github/logo.svg" width="360" alt="Oxtrope"></h1>

<p align="center"><b>Everything you need for 2D and 3D animation, in one tool.</b></p>

<p align="center">The convenience of React and TypeScript. The speed of Rust.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@oxtrope/react"><img src="https://img.shields.io/npm/v/@oxtrope/react?color=2746d6" alt="npm version"></a>
  <a href="#install"><img src="https://img.shields.io/badge/macOS_14+-Apple_Silicon-2b9c88" alt="macOS 14 or newer, Apple Silicon"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-free_up_to_3_people-ee6526" alt="Free for individuals and businesses of up to 3 people"></a>
</p>

<p align="center">
  <a href="https://oxtrope.dev">Website</a> ·
  <a href="https://oxtrope.dev/docs/">Docs</a> ·
  <a href="https://oxtrope.dev/pricing/">Pricing</a> ·
  <a href="https://x.com/oxtrope">X</a>
</p>

<p align="center"><a href="https://oxtrope.dev"><picture><source type="image/avif" srcset="https://oxtrope.dev/intro/clip.avif"><img src="https://oxtrope.dev/intro/clip.webp" width="720" alt="Short cuts from the film about Oxtrope: a prompt that asks for it, a flight through a world of blocks, a toy fair, breaking glass, a chase on horses, a rocket and the logo"></picture></a></p>

Oxtrope turns React components into video. You write the scene in TypeScript, and the render pipeline behind it is written in Rust: it draws the 2D, carries three.js to the GPU, puts each frame together and encodes the MP4 with its sound. No browser runs in between, and that is what makes it fast.

- **2D and 3D in one frame.** Text, shapes, SVG, images and video clips, together with three.js scenes through React Three Fiber.
- **Native all the way.** React → Rust → GPU → hardware encoder → MP4.
- **Ready for AI agents.** The documentation of your version is installed with it.

## Install

Oxtrope needs a Mac with Apple Silicon, macOS 14 or newer, and Node 26.

> For now only macOS is supported. Other operating systems are planned.

```
npm install --save-exact @oxtrope/react
```

> Small API changes may come between 0.1.x versions; `--save-exact` keeps npm from taking a newer one by itself.

React and three.js come along with it, in versions that fit.

Then make your first video: [Getting started](https://oxtrope.dev/docs/start/).

## The same film in three tools

<p align="center"><a href="https://oxtrope.dev/compare/"><picture><source type="image/avif" srcset="https://oxtrope.dev/compare/clip.avif"><img src="https://oxtrope.dev/compare/clip.webp" width="640" alt="A small city in 3D: the evening comes, its windows light up, a clock stands behind it and a chart counts the windows"></picture></a></p>

<table align="center">
  <tr><th></th><th>Render time</th><th>Peak memory</th></tr>
  <tr><td><img src=".github/logo.svg" width="110" alt="Oxtrope"></td><td align="right"><b>3.1 s</b></td><td align="right"><b>0.6 GB</b></td></tr>
  <tr><td><b>Remotion</b></td><td align="right">10.6 s</td><td align="right">3.4 GB</td></tr>
  <tr><td><b>HyperFrames</b></td><td align="right">11.7 s</td><td align="right">3.2 GB</td></tr>
</table>

<p align="center">Twenty seconds in Full HD on a MacBook Air M4. <a href="https://oxtrope.dev/compare/">See the whole film, the three sources and how it was measured</a></p>

## Documentation

The documentation is at [oxtrope.dev/docs](https://oxtrope.dev/docs/). The one of the version you installed is also in `node_modules/@oxtrope/react/docs/index.md`; `npx oxtrope --help` lists the commands.

If you work with an AI agent, paste this line into its instructions, such as `AGENTS.md`:

```
Videos here are made with Oxtrope. The documentation of the installed version is at: node_modules/@oxtrope/react/docs/index.md
```
