// A slow CI runner takes more than the library's one second to answer the fake server; a wait ends as soon as it holds.
import { configure } from "@testing-library/react";

configure({ asyncUtilTimeout: 5000 });
