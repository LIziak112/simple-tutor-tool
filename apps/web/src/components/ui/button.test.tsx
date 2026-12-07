import { createRef, type MouseEvent } from "react";
import { Link, MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render-with-portal";
import { Button } from "./button";

it("忙碌呈现保留固定名称，禁用仍由调用方控制", () => {
  const click = vi.fn();
  const { rerender } = render(
    <Button busy onClick={click}>
      保存更改
    </Button>,
  );
  const button = screen.getByRole("button", { name: "保存更改" });
  expect(button).toHaveAttribute("aria-busy", "true");
  expect(button).toBeEnabled();
  fireEvent.click(button);
  expect(click).toHaveBeenCalledTimes(1);
  rerender(
    <Button busy disabled onClick={click}>
      保存更改
    </Button>,
  );
  fireEvent.click(button);
  expect(click).toHaveBeenCalledTimes(1);
  rerender(<Button onClick={click}>保存更改</Button>);
  expect(button).not.toHaveAttribute("aria-busy");
});

it("asChild 保留实际链接、ref 与两层事件，忙碌不替换链接", () => {
  const ref = createRef<HTMLButtonElement>();
  const click = vi.fn();
  const childClick = vi.fn((event: MouseEvent<HTMLAnchorElement>) =>
    event.preventDefault(),
  );
  render(
    <MemoryRouter>
      <Button asChild busy ref={ref} onClick={click}>
        <Link to="/s/home" onClick={childClick}>
          返回首页
        </Link>
      </Button>
    </MemoryRouter>,
  );
  const link = screen.getByRole("link", { name: "返回首页" });
  expect(ref.current).toBe(link);
  expect(link).toHaveAttribute("href", "/s/home");
  expect(link).toHaveAttribute("aria-busy", "true");
  fireEvent.click(link);
  expect(childClick).toHaveBeenCalledTimes(1);
  expect(click).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("小尺寸与图标按钮在移动端与 iPad 横屏粗指针下均保持至少 44×44px 热区且零 filter 类名", () => {
  render(
    <div>
      <Button size="xs">返回错题本</Button>
      <Button size="sm">查看题干圈画</Button>
      <Button size="icon-xs" aria-label="紧凑图标">
        ×
      </Button>
      <Button size="icon-sm" aria-label="小号图标">
        ←
      </Button>
    </div>,
  );

  for (const label of ["返回错题本", "查看题干圈画"]) {
    const btn = screen.getByRole("button", { name: label });
    const tokens = btn.className.split(/\s+/);
    expect(tokens).toContain("max-md:min-h-11");
    expect(tokens).toContain("pointer-coarse:min-h-11");
    expect(tokens).not.toContain("pointer-coarse:min-h-9");
    expect(tokens).not.toContain("pointer-coarse:min-h-10");
    expect(tokens).not.toContain("max-md:min-h-10");
    expect(btn.className).not.toMatch(/brightness-|backdrop-blur|filter/);
  }

  for (const label of ["紧凑图标", "小号图标"]) {
    const iconBtn = screen.getByRole("button", { name: label });
    const tokens = iconBtn.className.split(/\s+/);
    expect(tokens).toContain("max-md:size-11");
    expect(tokens).toContain("pointer-coarse:size-11");
    expect(tokens).not.toContain("pointer-coarse:size-9");
    expect(tokens).not.toContain("pointer-coarse:size-10");
    expect(tokens).not.toContain("max-md:size-10");
    expect(iconBtn.className).not.toMatch(/brightness-|backdrop-blur|filter/);
  }
});
