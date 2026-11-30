// jsdom unit test — the default home for behavior jsdom can prove
// (callbacks, disabled / loading, validation, ARIA state).
// Layout, CSS, and design-decision interactions go in
// `component.test.stories.tsx` instead. See rules/test-placement.md.
//
// Jest: replace `vi` with `jest` and drop the `vitest` import.
import { composeStories } from "@storybook/react-vite";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import * as stories from "./component.stories";

// If the adapter has no `composeStories`, import `Component` directly
// and render it with explicit props instead.
const { Default } = composeStories(stories);

describe("Component", () => {
  it("calls onClick once when clicked", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Default onClick={onClick}>Click me</Default>);

    await user.click(screen.getByRole("button", { name: /click me/i }));

    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("does not call onClick when disabled", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Default onClick={onClick} disabled>
        Click me
      </Default>,
    );

    const button = screen.getByRole("button", { name: /click me/i });
    expect(button).toBeDisabled();
    await user.click(button);

    expect(onClick).not.toHaveBeenCalled();
  });

  // Only keep this case if the component actually blocks interaction
  // while loading (a spinner alone does NOT prevent clicks). Delete it
  // if `isLoading` is purely cosmetic on the component under test.
  it("does not call onClick while loading", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Default onClick={onClick} isLoading>
        Saving…
      </Default>,
    );

    await user.click(screen.getByRole("button", { name: /saving/i }));

    expect(onClick).not.toHaveBeenCalled();
  });
});
