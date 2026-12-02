import { useState } from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@/test/render-with-portal";
import { chooseSelectOption } from "@/test/select-test-utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./select";

function DemoEmptySelect() {
  const [course, setCourse] = useState("c1");
  return (
    <div>
      <label htmlFor="demo-course">按课程筛选</label>
      <Select value={course} onValueChange={setCourse}>
        <SelectTrigger id="demo-course" aria-label="按课程筛选">
          <SelectValue placeholder="不限课程" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="">不限课程</SelectItem>
          <SelectItem value="c1">九年级数学</SelectItem>
          <SelectItem value="c2">物理力学</SelectItem>
        </SelectContent>
      </Select>
      <output data-testid="selected-course">{course || "EMPTY"}</output>
    </div>
  );
}

describe("Select with empty-value sentinel", () => {
  it("supports empty string value without throwing and maps back to empty string on selection", async () => {
    render(<DemoEmptySelect />);
    expect(screen.getByTestId("selected-course")).toHaveTextContent("c1");
    await chooseSelectOption(/按课程筛选/, "物理力学");
    expect(screen.getByTestId("selected-course")).toHaveTextContent("c2");
    await chooseSelectOption(/按课程筛选/, "不限课程");
    expect(screen.getByTestId("selected-course")).toHaveTextContent("EMPTY");
  });
});
