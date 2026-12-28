import { Component, type ReactNode, type ErrorInfo } from "react";
import { Icon } from "./icons";

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

/**
 * Error boundary that catches rendering errors and prevents the entire app
 * from going blank. Shows a fallback message with a reload button.
 */
export default class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("ErrorBoundary caught:", error, info);
  }

  handleReload = () => {
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            height: "100%",
            gap: "12px",
            color: "var(--text-secondary)",
            background: "var(--bg-primary)",
          }}
        >
          <div style={{ color: "var(--accent-danger)" }}><Icon name="alert" size={44} strokeWidth={1.5} /></div>
          <div style={{ fontSize: "16px", fontWeight: 600 }}>渲染出错</div>
          <div
            style={{
              fontSize: "13px",
              maxWidth: "500px",
              textAlign: "center",
              color: "var(--text-muted)",
            }}
          >
            {this.state.error?.message ?? "未知错误"}
          </div>
          <button
            onClick={this.handleReload}
            style={{
              padding: "8px 20px",
              borderRadius: "6px",
              border: "1px solid var(--border-color)",
              background: "var(--bg-tertiary)",
              color: "var(--text-primary)",
              cursor: "pointer",
              fontSize: "13px",
            }}
          >
            重试
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
