// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import {
  Fragment,
  Suspense,
  use,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { state, navigation } = vi.hoisted(() => {
  const state = {
    pending: [] as Array<() => void>,
    show: (() => {}) as (payload: Promise<void>) => void,
    dispatch: vi.fn(),
  };
  const navigation = () => ({
    useRouter: () => ({
      refresh: () => {
        let resolve!: () => void;
        state.show(
          new Promise<void>((land) => {
            resolve = land;
          }),
        );
        state.pending.push(resolve);
      },
    }),
  });
  return { state, navigation };
});
vi.mock("next/navigation", navigation);
vi.mock(
  "../../../apps/ops-console-web/node_modules/next/navigation",
  navigation,
);
vi.mock("../../../apps/ops-console-web/lib/api-client", () => ({
  getOpsClient: () => ({ dispatchOrder: state.dispatch }),
}));
import * as refreshModule from "../../../apps/ops-console-web/components/dispatch-auto-refresh";
const { DispatchAutoRefresh } = refreshModule;
// The old revision has no coordinator; exercise its real separate transitions.
const DispatchRefreshProvider =
  (
    refreshModule as {
      DispatchRefreshProvider?: ComponentType<{ children: ReactNode }>;
    }
  ).DispatchRefreshProvider ?? Fragment;
import { OpsDispatchCreateButton } from "../../../apps/ops-console-web/components/ops-dispatch-create-button";

function Tree({ children }: { children: ReactNode }) {
  const [payload, setPayload] = useState<Promise<void> | null>(null);
  state.show = setPayload;
  if (payload) use(payload);
  return children;
}
function mount() {
  return render(
    <Suspense fallback={null}>
      <Tree>
        <DispatchRefreshProvider>
          <DispatchAutoRefresh intervalMs={5000} />
          <OpsDispatchCreateButton orderId="order-one" locale="en" />
        </DispatchRefreshProvider>
      </Tree>
    </Suspense>,
  );
}
beforeEach(() => {
  state.pending = [];
  state.dispatch.mockReset();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("holds periodic refresh throughout POST and slow authoritative refresh, and cannot create again after 201", async () => {
  let acknowledge!: () => void;
  state.dispatch.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        acknowledge = resolve;
      }),
  );
  mount();
  await act(async () => {
    fireEvent.click(screen.getByRole("button"));
  });
  await act(async () => {
    vi.advanceTimersByTime(15000);
  });
  expect(state.pending).toHaveLength(0);
  await act(async () => {
    acknowledge();
  });
  expect(state.pending).toHaveLength(1);
  await act(async () => {
    vi.advanceTimersByTime(35000);
  });
  expect(state.pending).toHaveLength(1);
  await act(async () => {
    state.pending[0]!();
  });
  // A stale/degraded payload with no persisted job does not enable another POST.
  expect(screen.getByRole("button").hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button"));
  expect(state.dispatch).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(5000);
  });
  expect(state.pending).toHaveLength(2);
});

it("queues mutation readback behind an already pending periodic render", async () => {
  state.dispatch.mockResolvedValue({ dispatchJobId: "persisted-job" });
  mount();
  await act(async () => {
    vi.advanceTimersByTime(5000);
  });
  expect(state.pending).toHaveLength(1);
  await act(async () => {
    fireEvent.click(screen.getByRole("button"));
  });
  expect(state.dispatch).toHaveBeenCalledTimes(1);
  expect(state.pending).toHaveLength(1);
  await act(async () => {
    state.pending[0]!();
  });
  expect(state.pending).toHaveLength(2);
  await act(async () => {
    vi.advanceTimersByTime(30000);
  });
  expect(state.pending).toHaveLength(2);
  await act(async () => {
    state.pending[1]!();
  });
});
