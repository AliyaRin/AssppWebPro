import { Component, type ErrorInfo, type ReactNode } from 'react';
import i18n from '../../i18n';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Without a boundary, any render error unmounts the whole tree and leaves a
 * blank white page with no clue for the user. The most common trigger in this
 * app is a page-translation extension rewriting text nodes React still owns
 * ("Failed to execute 'insertBefore' on 'Node'"), so the fallback names that
 * cause and keeps the message visible for reporting.
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[asspp] render failed', error, info.componentStack);
  }

  private reload = () => {
    window.location.reload();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const isDomError = /insertBefore|removeChild|appendChild|not a child/i.test(error.message);

    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50 px-4 py-10 dark:bg-gray-950">
        <div className="w-full max-w-xl space-y-4 rounded-3xl bg-white p-6 shadow-sm ring-1 ring-black/5 dark:bg-gray-900 dark:ring-white/10">
          <h1 className="text-lg font-semibold text-gray-900 dark:text-white">
            {i18n.t('errors.boundary.title', { defaultValue: '页面渲染出错' })}
          </h1>
          <p className="text-sm text-gray-600 dark:text-gray-400">
            {isDomError
              ? i18n.t('errors.boundary.domHint', {
                  defaultValue: '看起来是浏览器翻译插件改写了页面结构。请对本站点关闭自动翻译后重新加载。',
                })
              : i18n.t('errors.boundary.hint', {
                  defaultValue: '请重新加载页面；如果反复出现，请把下面的信息反馈给维护者。',
                })}
          </p>
          <pre className="max-h-40 overflow-auto rounded-xl bg-gray-100 p-3 text-xs leading-relaxed text-gray-700 dark:bg-gray-800 dark:text-gray-300">
            {error.message}
          </pre>
          <button
            onClick={this.reload}
            className="min-h-11 rounded-full bg-blue-600 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
          >
            {i18n.t('errors.boundary.reload', { defaultValue: '重新加载' })}
          </button>
        </div>
      </div>
    );
  }
}
