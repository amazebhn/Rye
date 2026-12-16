import React, { Suspense, lazy, useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { SopProvider } from "./contexts/SopContext";
import { SkillProvider } from "./contexts/SkillContext";
import { MemoryProvider } from "./contexts/MemoryContext";
import { AgentProvider } from "./contexts/AgentContext";
import { EnvProvider } from "./contexts/EnvContext";
import { publishApiMutations } from "./utils/sync";
import { isWelcomePath, WELCOME_PATH } from "./utils/routes";
import { fetchSetupState } from "./utils/setupApi";
import "allo-font";
import "./index.css"
import { initTheme } from "./utils/theme";

initTheme();
publishApiMutations();

// The first run (docs/design/onboarding.md §5): a page of its own, without the app round it, loaded only when shown.
const FirstRun = lazy(() => import("./components/setup/FirstRun"));

/** Only an empty address (Home or a blank chat) is ever sent to the welcome, and only on a new install. */
const isEmptyAddress = (pathname: string) => pathname === "/" || pathname === "/new" || pathname === "/new/";
/** How long a page load waits for the server to say whether this install is new before showing the app anyway. */
const FIRST_RUN_WAIT_MS = 1500;

function Root() {
  const [welcome, setWelcome] = useState(() => isWelcomePath(window.location.pathname));
  // An empty address waits (briefly) for the answer, so a new install never flashes Home first.
  const [deciding, setDeciding] = useState(() => isEmptyAddress(window.location.pathname));

  useEffect(() => {
    if (!deciding) return;
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        setDeciding(false);
      }
    };
    const timer = window.setTimeout(finish, FIRST_RUN_WAIT_MS);
    void fetchSetupState().then((res) => {
      window.clearTimeout(timer);
      if (done) return;
      // A Rye that already works is never redirected: the server answers false for any install with chats or settings.
      if (res?.first_run && isEmptyAddress(window.location.pathname)) {
        window.history.replaceState(null, "", WELCOME_PATH);
        setWelcome(true);
      }
      finish();
    });
    return () => window.clearTimeout(timer);
  }, [deciding]);

  // Run setup again (Settings → Advanced) and leaving the welcome are in-app moves (openAppPath fires popstate).
  useEffect(() => {
    const onPop = () => setWelcome(isWelcomePath(window.location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  if (deciding) return null;
  if (welcome) {
    return (
      <Suspense fallback={null}>
        <FirstRun />
      </Suspense>
    );
  }
  return (
    <SopProvider>
      <SkillProvider>
        <MemoryProvider>
          <AgentProvider>
            <EnvProvider>
              <App />
            </EnvProvider>
          </AgentProvider>
        </MemoryProvider>
      </SkillProvider>
    </SopProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>
);
