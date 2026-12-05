import { createContext } from "react";

/** 仅题面内固定公开指令的几何，题外讲义保留原交互。 */
export const QuestionDslContext = createContext<2 | 3 | 4 | null>(null);
