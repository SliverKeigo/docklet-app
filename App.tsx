import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { MainScreen } from "./src/screens/MainScreen";

mount(() => (
  <Window id="main" title="Docklet" titleBar={{ style: "hidden" }} defaultSize={{ width: 1200, height: 760 }}>
    {MainScreen}
  </Window>
));
