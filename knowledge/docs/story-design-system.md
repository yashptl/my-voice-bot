---
ref: story:design-system
title: Getting other teams to adopt a shared component library
refs: [role:magenta, skill:module-federation, skill:react]
---
Situation: Magenta Connect had several apps that looked and behaved differently. Yash set the baseline for a shared design system: the colors and themes, the components needed down to the small ones, and how each one behaves. Yash served it to every app through Module Federation, so each app loads the shared components at run time.

The hard part: one app was built with Webpack and another with Vite, and the two did not work together easily. Yash made the shared library work in both, added tests, and kept it easy to add new components.

Leading without authority: the other developers did not report to Yash, so Yash made the right way the easy way. Yash built a small playground app where a developer picks a component, configures it with dropdowns, previews it with sample data, and copies the finished code. Yash also published a guide for developers' AI coding agents next to the library itself, with examples of which component fits where and how to use it.

Result: the library was hard to misuse and easy to pick up, and developers adopted it well.
