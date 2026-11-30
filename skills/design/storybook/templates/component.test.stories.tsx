// Storybook interaction tests — ONLY for behavior jsdom cannot prove
// (real layout, CSS, focus across portals) or a design decision worth
// replaying in the Interactions panel. Logic checks (callback fires,
// disabled blocks, validation text) belong in `component.test.tsx`.
// See rules/test-placement.md.
//
// Delete the example below and write one story per decision or
// browser-only behavior the Phase 1 inventory classified as `storybook`.
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

import { Component } from "./component";

const meta: Meta<typeof Component> = {
  title: "Components/Component/Tests",
  component: Component,
  tags: ["test"],
  parameters: {
    chromatic: { disableSnapshot: true },
    layout: "padded",
  },
};

export default meta;
type Story = StoryObj<typeof Component>;

export const FocusReturnsToTriggerOnClose: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "Decision: closing the dialog returns focus to the button that opened it. Why: keyboard users keep their place instead of restarting from the top of the page.",
      },
    },
  },
  render: (args) => <Component {...args} />,
  play: async ({ canvasElement, step }) => {
    const canvas = within(canvasElement);
    const trigger = await canvas.findByRole("button", { name: /open/i });

    await step("Keyboard user opens the dialog", async () => {
      trigger.focus();
      await userEvent.keyboard("{Enter}");
      // Dialogs usually portal to document.body, outside `canvasElement`.
      const body = within(canvasElement.ownerDocument.body);
      await expect(await body.findByRole("dialog")).toBeVisible();
    });

    await step("Escape closes it and focus returns to the trigger", async () => {
      await userEvent.keyboard("{Escape}");
      // A closing animation keeps the dialog mounted briefly.
      await waitFor(() =>
        expect(
          within(canvasElement.ownerDocument.body).queryByRole("dialog"),
        ).toBeNull(),
      );
      await expect(trigger).toHaveFocus();
    });
  },
};
