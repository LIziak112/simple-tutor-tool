import { fireEvent, screen, within } from "@testing-library/react";

/**
 * 打开 Radix `<Select />` 下拉弹层并返回对应的 `listbox` 容器（若已是原生 `<select>` 则直接返回其自身）。
 */
export async function openSelect(
  labelOrTrigger: string | RegExp | HTMLElement,
): Promise<HTMLElement> {
  const trigger =
    typeof labelOrTrigger === "string" || labelOrTrigger instanceof RegExp
      ? screen.getByRole("combobox", { name: labelOrTrigger })
      : labelOrTrigger;

  if (trigger instanceof HTMLSelectElement) {
    return trigger;
  }

  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  return screen.findByRole("listbox");
}

/**
 * 兼容 Radix `<Select />`（combobox + portal listbox）与原生 `<select>` 的测试选择工具函数。
 * - `labelOrTrigger` 可传入无障碍标签名（字符串 / 正则）或已定位到的触发器元素；
 * - `optionText` 为目标选项的展示文案（字符串或正则）。
 */
export async function chooseSelectOption(
  labelOrTrigger: string | RegExp | HTMLElement,
  optionText: string | RegExp,
): Promise<void> {
  const trigger =
    typeof labelOrTrigger === "string" || labelOrTrigger instanceof RegExp
      ? screen.getByRole("combobox", { name: labelOrTrigger })
      : labelOrTrigger;

  if (trigger instanceof HTMLSelectElement) {
    const options = Array.from(trigger.options);
    const matched = options.find((opt) =>
      typeof optionText === "string"
        ? opt.textContent?.trim() === optionText || opt.value === optionText
        : optionText.test(opt.textContent ?? ""),
    );
    if (!matched) {
      throw new Error(`未在原生 <select> 中找到选项：${String(optionText)}`);
    }
    fireEvent.change(trigger, { target: { value: matched.value } });
    return;
  }

  const listbox = await openSelect(trigger);
  const matchedOptions = await within(listbox).findAllByRole("option", {
    name: optionText,
  });
  const option = matchedOptions[0]!;
  fireEvent.pointerUp(option);
  fireEvent.click(option);
}
