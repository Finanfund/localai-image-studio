# Third-party notices

## Web workbench

The browser client, Android workbench and desktop client share Web code. Versions below follow the [Web lockfile](local.AI/Web/package-lock.json). The links in the last column point to the complete notices included with this source distribution.

| Component | Version | Role | License and credit |
| --- | --- | --- | --- |
| [React](https://github.com/facebook/react/tree/main/packages/react) | 19.3.1 | UI components and JSX runtime | [MIT · Meta Platforms, Inc. and affiliates](docs/licenses/web/react.txt) |
| [React DOM](https://github.com/facebook/react/tree/main/packages/react-dom) | 19.3.1 | Browser rendering and portals | [MIT · Meta Platforms, Inc. and affiliates](docs/licenses/web/react-dom.txt) |
| [Scheduler](https://github.com/facebook/react/tree/main/packages/scheduler) | 0.28.0 | React DOM task scheduling | [MIT · Meta Platforms, Inc. and affiliates](docs/licenses/web/scheduler.txt) |
| [Lucide React](https://github.com/lucide-icons/lucide/tree/0.468.0/packages/lucide-react) | 0.468.0 | Icons and React bindings | [ISC · Lucide Contributors, with Feather credits](docs/licenses/web/lucide-react.txt) |
| [Feather](https://github.com/feathericons/feather) | Included through Lucide | Original artwork for [Feather-derived icons](https://lucide.dev/license) | [MIT · Cole Bemis](docs/licenses/web/feather.txt) |
| [Vite](https://github.com/vitejs/vite) | 7.3.8 | Client-side preload helper code that Vite can emit in production builds | [MIT · VoidZero Inc. and Vite contributors](docs/licenses/web/vite.txt) |

The Lucide notice is the one supplied with the locked package. The [Feather license](https://github.com/feathericons/feather/blob/main/LICENSE) is included separately for the underlying icons. The Vite notice reproduces the core license from the installed package. Build tools have their own license files in their respective packages.

## Mask editor

The [vendor source notes](ComfyUI/app/custom_nodes/LocalAI-CreativeTools/web/vendor/SOURCES.md) identify the upstream revisions and local changes.

- LazyBrush and LazyPoint from [lazy-brush](https://github.com/dulnan/lazy-brush) · [MIT notice](ComfyUI/app/custom_nodes/LocalAI-CreativeTools/web/vendor/LICENSE-lazy-brush.txt)
- LivewireScissors and BucketQueue from [Cornerstone3D](https://github.com/cornerstonejs/cornerstone3D) · [MIT notice](ComfyUI/app/custom_nodes/LocalAI-CreativeTools/web/vendor/LICENSE-cornerstone3d.txt)

## Android

See the [Android runtime notices](local.AI/Android/NOTICE.md) and [license files](local.AI/Android/licenses/).

These notices apply only to the identified third-party materials. They grant no license to the original project code, user media or model weights.
