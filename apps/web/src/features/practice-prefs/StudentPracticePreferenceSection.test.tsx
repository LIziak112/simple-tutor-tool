import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@/test/render-with-portal";
import {
  bindPracticePreferenceAccount,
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

describe("默认反馈节奏设置区", () => {
  it("默认未设置（跟随单元推荐选中），不渲染布局或键盘快捷键假开关，显式切换暂存并置脏", () => {
    render(<StudentPracticePreferenceSection />);
    expect(screen.getByRole("radio", { name: /跟随单元推荐/ })).toBeChecked();
    expect(
      screen.getByRole("radio", { name: /每题提交后查看/ }),
    ).not.toBeChecked();
    expect(screen.getByRole("radio", { name: /交卷后查看/ })).not.toBeChecked();
    expect(screen.queryByRole("radio", { name: /列表作答/ })).toBeNull();
    expect(screen.queryByRole("radio", { name: /单题专注/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /键盘快捷键/ })).toBeNull();

    const save = screen.getByRole("button", { name: "保存默认节奏" });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: /交卷后查看/ }));
    expect(save).toBeEnabled();
    fireEvent.click(screen.getByRole("radio", { name: /跟随单元推荐/ }));
    expect(save).toBeDisabled();
    expect(localStorage.getItem(storageKey())).toBeNull();
  });

  it("保存往返：显式节奏写入存储；改回未设置后键缺省", () => {
    render(<StudentPracticePreferenceSection />);
    fireEvent.click(screen.getByRole("radio", { name: /每题提交后查看/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存默认节奏" }));
    expect(getPracticePreference().feedback).toBe("per_question");
    expect(JSON.parse(localStorage.getItem(storageKey()) ?? "{}")).toMatchObject(
      {
        feedback: "per_question",
      },
    );

    fireEvent.click(screen.getByRole("radio", { name: /跟随单元推荐/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存默认节奏" }));
    expect(getPracticePreference().feedback).toBeNull();
    expect(
      JSON.parse(localStorage.getItem(storageKey()) ?? "{}"),
    ).not.toHaveProperty("feedback");
    expect(screen.getByText("默认反馈节奏已保存")).toBeInTheDocument();
  });

  it("草稿暂存不丢：重渲染与跨标签修改不覆盖，可显式载入或取消恢复已保存值", () => {
    const view = render(<StudentPracticePreferenceSection />);
    fireEvent.click(screen.getByRole("radio", { name: /每题提交后查看/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存默认节奏" }));

    fireEvent.click(screen.getByRole("radio", { name: /交卷后查看/ }));
    view.rerender(<StudentPracticePreferenceSection />);
    expect(screen.getByRole("radio", { name: /交卷后查看/ })).toBeChecked();

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: storageKey(),
          newValue:
            '{"version":1,"feedback":"after_attempt","keyboardShortcuts":true}',
          storageArea: localStorage,
        }),
      );
    });
    // 基线变更为 after_attempt，提示其他页面已修改，可显式载入已保存值
    expect(
      screen.getByText(/其他页面已修改默认反馈节奏/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "载入已保存值" }));
    expect(screen.getByRole("radio", { name: /交卷后查看/ })).toBeChecked();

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
    fireEvent.click(screen.getByRole("button", { name: "保存默认节奏" }));
    expect(
      screen.getByText(/未能保存默认反馈节奏，请确认账号和浏览器存储后重试/),
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /交卷后查看/ })).toBeChecked();
    expect(getPracticePreference().feedback).toBeNull();
    vi.restoreAllMocks();
    view.unmount();

    bindPracticePreferenceAccount(null);
    render(<StudentPracticePreferenceSection />);
    expect(screen.getByText(/登录后可设置默认反馈节奏/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存默认节奏" })).toBeDisabled();
  });
});
