// Target: React Native Web (`@storybook/react-native-web`).
// On-device target: replace `storybook/test` with
// `@testing-library/react-native` (keep `expect` from `storybook/test`)
// and replace the `userEvent.pointer` press-and-hold with
// `fireEvent(pressable, "pressIn")` / `"pressOut"`.
// `toHaveStyle` needs an HTML element: on-device, assert the pressed
// style through the component's style prop instead (e.g. `expect(
// pressable.props.style)`).
//
// Storybook interaction tests — ONLY for gesture, layout, or animation
// behavior and design decisions worth replaying. Logic checks (press
// fires, disabled blocks) belong in a `component.test.tsx` using
// `@testing-library/react-native` under Jest, with no device needed.
// See rules/test-placement.md and rules/react-native.md.
import type { Meta, StoryObj } from "@storybook/react-native-web";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { View } from "react-native";

import { Component } from "./component";

const meta: Meta<typeof Component> = {
  title: "Components/Component/Tests",
  component: Component,
  tags: ["test"],
  parameters: {
    chromatic: { disableSnapshot: true },
  },
  decorators: [
    (Story) => (
      <View style={{ padding: 16 }}>
        <Story />
      </View>
    ),
  ],
};

export default meta;
type Story = StoryObj<typeof Component>;

export const PressedStateShowsImmediateFeedback: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "Decision: the pressable shows its pressed style on touch-down, not on release. Why: a visible response within one frame tells the user the tap registered.",
      },
    },
  },
  render: (args) => (
    <Component {...args} accessibilityRole="button" testID="component-pressable">
      Tap me
    </Component>
  ),
  play: async ({ canvasElement, step }) => {
    const canvas = within(canvasElement);
    // One `setup()` instance: direct `userEvent.pointer` calls each start
    // with fresh pointer state, so the release would have no position.
    const user = userEvent.setup();

    await step("User presses and holds the pressable", async () => {
      // Locator ladder: prefer accessibilityRole / accessibilityLabel
      // in the component source. `testID` is the escape hatch.
      const pressable = await canvas.findByRole("button", { name: /tap me/i });
      await user.pointer({ keys: "[MouseLeft>]", target: pressable });
      // react-native-web exposes pressed state only through `style`, not ARIA.
      await expect(pressable).toHaveStyle({ opacity: 0.6 }); // match the component's pressed style
    });

    await step("Releasing clears the pressed state", async () => {
      await user.pointer({ keys: "[/MouseLeft]" });
      await expect(
        await canvas.findByRole("button", { name: /tap me/i }),
      ).not.toHaveStyle({ opacity: 0.6 });
    });
  },
};
