import { Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Studio } from "./studio/Studio";

class ErrorBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main role="alert">
        <h1>界面遇到错误</h1>
        <button onClick={() => location.reload()}>重新加载界面</button>
        <button onClick={() => {
          location.hash = "";
          this.setState({ failed: false });
        }}>返回首页</button>
      </main>
    );
  }
}

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary><Studio /></ErrorBoundary>,
);
