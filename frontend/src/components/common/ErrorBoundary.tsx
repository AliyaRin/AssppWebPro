import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Keep a bad render from leaving a completely blank page. Authentication and
 * SAP setup touch browser APIs that can fail on unsupported setups, so surface
 * the reason instead of showing the user an empty screen.
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Unhandled UI error', error, info);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-gray-50 p-6 text-center text-gray-900 dark:bg-gray-950 dark:text-gray-100">
        <h1 className="text-lg font-semibold">页面出现异常 / Something went wrong</h1>
        <p className="max-w-md break-words text-sm text-gray-500 dark:text-gray-400">{error.message}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="min-h-11 rounded-full bg-blue-600 px-6 py-2 text-sm font-semibold text-white hover:bg-blue-700"
        >
          重新加载 / Reload
        </button>
      </div>
    );
  }
}
