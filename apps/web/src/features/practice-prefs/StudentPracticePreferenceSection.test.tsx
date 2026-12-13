import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@/test/render-with-portal";
import {
  bindPracticePreferenceAccount,
  getExtendedPracticePreference,
  getPracticePreference,
} from "./practice-preference-store";
import { StudentPracticePreferenceSection } from "./StudentPracticePreferenceSection";

const storageKey = () =>
  `ownclass:practice-pref:${JSON.stringify([location.origin, "student", "student-1"])}`;

beforeEach(() => {
  localStorage.clear();
  bindPracticePreferenceAccount(null);
  bindPracticePreferenceAccount("student-1");
});

describe("学生学习偏好设置区", () => {
  it("默认反馈节奏与默认布局均未设置，键盘快捷键默认开启；切换任意项均先暂存并置脏", () => {
    render(<StudentPracticePreferenceSection />);
    expect(screen.getByRole("radio", { name: /跟随单元推荐/ })).toBeChecked();
    expect(
      screen.getByRole("radio", { name: /每题提交后查看/ }),
    ).not.toBeChecked();
    expect(screen.getByRole("radio", { name: /交卷后查看/ })).not.toBeChecked();

    expect(
      screen.getByRole("button", { name: /按推荐自动选择/ }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /单题专注/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByRole("button", { name: /整卷浏览/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    const shortcutSwitch = screen.getByRole("switch", {
      name: /键盘快捷键开关/,
    });
    expect(shortcutSwitch).toHaveAttribute("aria-checked", "true");

    const save = screen.getByRole("button", { name: "保存学习偏好" });
    expect(save).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /单题专注/ }));
    expect(save).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /按推荐自动选择/ }));
    expect(save).toBeDisabled();
    expect(localStorage.getItem(storageKey())).toBeNull();
  });

  it("保存往返：反馈节奏、默认做题布局与键盘快捷键开关落盘生效；改回未设置后省略对应键", () => {
    render(<StudentPracticePreferenceSection />);
    fireEvent.click(screen.getByRole("radio", { name: /每题提交后查看/ }));
    fireEvent.click(screen.getByRole("button", { name: /单题专注/ }));
    fireEvent.click(screen.getByRole("switch", { name: /键盘快捷键开关/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存学习偏好" }));

    expect(getPracticePreference().feedback).toBe("per_question");
    expect(getExtendedPracticePreference()).toMatchObject({
      accountId: "student-1",
      feedback: "per_question",
      layout: "single",
      keyboardShortcuts: false,
    });
    expect(JSON.parse(localStorage.getItem(storageKey()) ?? "{}")).toEqual({
      version: 1,
      feedback: "per_question",
      layout: "single",
      keyboardShortcuts: false,
    });

    fireEvent.click(screen.getByRole("radio", { name: /跟随单元推荐/ }));
    fireEvent.click(screen.getByRole("button", { name: /按推荐自动选择/ }));
    fireEvent.click(screen.getByRole("switch", { name: /键盘快捷键开关/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存学习偏好" }));

    expect(getPracticePreference().feedback).toBeNull();
    expect(getExtendedPracticePreference().layout).toBeNull();
    expect(getExtendedPracticePreference().keyboardShortcuts).toBe(true);
    const rawSaved = JSON.parse(localStorage.getItem(storageKey()) ?? "{}");
    expect(rawSaved).not.toHaveProperty("feedback");
    expect(rawSaved).not.toHaveProperty("layout");
    expect(rawSaved.keyboardShortcuts).toBe(true);
    expect(screen.getByText("学习偏好已保存")).toBeInTheDocument();
  });

  it("草稿暂存不丢：重渲染与跨标签修改不覆盖，可显式载入或取消恢复已保存值", () => {
    const view = render(<StudentPracticePreferenceSection />);
    fireEvent.click(screen.getByRole("radio", { name: /每题提交后查看/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存学习偏好" }));

    fireEvent.click(screen.getByRole("radio", { name: /交卷后查看/ }));
    fireEvent.click(screen.getByRole("button", { name: /整卷浏览/ }));
    view.rerender(<StudentPracticePreferenceSection />);
    expect(screen.getByRole("radio", { name: /交卷后查看/ })).toBeChecked();
    expect(screen.getByRole("button", { name: /整卷浏览/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: storageKey(),
          newValue:
            '{"version":1,"layout":"single","feedback":"after_attempt","keyboardShortcuts":false}',
          storageArea: localStorage,
        }),
      );
    });
    expect(
      screen.getByText(/其他页面已修改学习偏好/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "载入已保存值" }));
    expect(screen.getByRole("radio", { name: /交卷后查看/ })).toBeChecked();
    expect(screen.getByRole("button", { name: /单题专注/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      screen.getByRole("switch", { name: /键盘快捷键开关/ }),
    ).toHaveAttribute("aria-checked", "false");

    fireEvent.click(screen.getByRole("radio", { name: /每题提交后查看/ }));
    fireEvent.click(screen.getByRole("button", { name: "取消更改" }));
    expect(screen.getByRole("radio", { name: /交卷后查看/ })).toBeChecked();
    expect(getPracticePreference().feedback).toBe("after_attempt");
  });

  it("保存失败给出明确提示且草稿保留；未绑定账号时禁用保存", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("空间不足");
    });
    const view = render(<StudentPracticePreferenceSection />);
    fireEvent.click(screen.getByRole("radio", { name: /交卷后查看/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存学习偏好" }));
    expect(
      screen.getByText(/未能保存学习偏好，请确认账号和浏览器存储后重试/),
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /交卷后查看/ })).toBeChecked();
    expect(getPracticePreference().feedback).toBeNull();
    vi.restoreAllMocks();
    view.unmount();

    bindPracticePreferenceAccount(null);
    render(<StudentPracticePreferenceSection />);
    expect(screen.getByText(/登录后可设置默认反馈节奏/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存学习偏好" })).toBeDisabled();
  });
});
