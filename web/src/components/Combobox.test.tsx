import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Combobox from "./Combobox";

const options = ["Germany", "Sweden", "United Kingdom"];

function setup(initial = options) {
  const change = vi.fn();
  const user = userEvent.setup();
  const ui = (countries: string[]) => <>
    <label htmlFor="place" id="caption">Country</label>
    <Combobox id="place" labelledBy="caption" options={countries} value="Sweden" onChange={change} />
    <button>Continue</button>
  </>;
  const view = render(ui(initial));
  const trigger = screen.getByRole("button", {name: "Country Sweden"});
  return { trigger, user, change, update: (countries: string[]) => view.rerender(ui(countries)) };
}

it("returns focus on Escape, clears an unsuccessful search and leaves the country unchanged", async () => {
  const {trigger, user, change} = setup();
  await user.click(trigger);
  await user.keyboard("zz{ArrowDown}{Enter}");
  expect(screen.getByText("No matches")).toBeVisible();
  await user.keyboard("{Escape}");
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  await user.keyboard("{Enter}");
  expect(screen.getByRole("combobox", {name: "Country"})).toHaveValue("");
  expect(screen.getAllByRole("option")).toHaveLength(3);
  expect(change).not.toHaveBeenCalled();
});

it("resets search on Tab and outside clicks without taking focus back", async () => {
  const {trigger, user, change} = setup();
  const next = screen.getByRole("button", {name:"Continue"});
  for (const leave of [() => user.tab(), () => user.click(next)]) {
    await user.click(trigger);
    await user.keyboard("Swe");
    await leave();
    expect(next).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);
    expect(screen.getByPlaceholderText("Search")).toHaveValue("");
    await user.keyboard("{Escape}");
  }
  expect(change).not.toHaveBeenCalled();
});

it("keeps the active option and committed choice distinct and handles an initially empty list", async () => {
  const {trigger, user, change, update} = setup([]);
  await user.click(trigger);
  await user.keyboard("{ArrowDown}{Enter}");
  expect(change).not.toHaveBeenCalled();
  update(options);
  const input = screen.getByRole("combobox", {name:"Country"});
  expect(input).toHaveFocus();
  expect(input).toHaveAttribute("aria-controls", screen.getByRole("listbox").id);
  const active = () => document.getElementById(input.getAttribute("aria-activedescendant")!);
  expect(active()).toHaveTextContent("Germany");
  expect(screen.getByRole("option", {name:"Sweden"})).toHaveAttribute("aria-selected", "true");
  await user.keyboard("{ArrowUp}{ArrowDown}{ArrowDown}{ArrowDown}");
  expect(active()).toHaveTextContent("United Kingdom");
  update(["Germany"]);
  expect(active()).toHaveTextContent("Germany");
  await user.keyboard("{Enter}");
  expect(change).toHaveBeenCalledExactlyOnceWith("Germany");
  expect(trigger).toHaveFocus();
});
