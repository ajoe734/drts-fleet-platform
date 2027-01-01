"use client";
import { usePassengerLocale, usePassengerMessages } from "../../lib/i18n";
import { passengerFetch } from "../../lib/runtime-fetch";
import { isDemoMode, subscribeDemo } from "../../lib/demo/store";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import type { PassengerPaymentMethod } from "@drts/contracts";
import {
  PaymentAwareBookingClient,
  PassengerPaymentClient,
  paymentMethodExpired,
} from "@drts/passenger-client";
import {
  BookingScreen,
  type BookingPaymentSelection,
} from "../booking/booking-screen";
import { AuthAlert, AuthScreen, P5Btn } from "../auth/ui";
import { P5Title } from "../p5-ui";
import {
  PaymentMethodChoice,
  UnpaidPaymentNotice,
  passengerCardLabel,
} from "./payment-summary";

export function SignedOutBookingEntry() {
  const router = useRouter();
  const { auth } = usePassengerMessages();
  // The server cannot see the offline demo. Wait for browser storage before
  // redirecting, and unmount booking if the demo ends in another tab.
  const localDemo = useSyncExternalStore<boolean | undefined>(
    subscribeDemo,
    isDemoMode,
    () => undefined,
  );
  useEffect(() => {
    if (localDemo === false) router.replace("/login");
  }, [localDemo, router]);
  if (localDemo) return <PaymentBookingHome />;
  return (
    <AuthScreen title={<P5Title>{auth.login}</P5Title>} entry>
      <div role="status">{auth.load}</div>
    </AuthScreen>
  );
}

export function PaymentBookingHome() {
  const { payment: T } = usePassengerMessages();
  const { locale } = usePassengerLocale();

  const [actorId, setActorId] = useState<string>();
  const actor = useRef<string | undefined>(undefined);
  const [methods, setMethods] = useState<PassengerPaymentMethod[]>();
  const [selection, setSelection] = useState<BookingPaymentSelection>();
  const [unpaid, setUnpaid] = useState(false);
  const [failure, setFailure] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const epoch = useRef(0);
  const alive = useRef(true);
  const [paymentClient] = useState(
    () =>
      new PassengerPaymentClient({
        baseUrl: "",
        fetchFn: passengerFetch,
      }),
  );
  const [bookingClient] = useState(
    () =>
      new PaymentAwareBookingClient(
        { baseUrl: "", fetchFn: passengerFetch },
        {
          account: (account) => {
            if (!alive.current) return;
            const id =
              account?.status === "active"
                ? account.drtsPassengerId
                : undefined;
            if (actor.current !== id) {
              epoch.current++;
              actor.current = id;
              setActorId(id);
              setMethods(undefined);
              setSelection(undefined);
              setUnpaid(false);
            }
          },
          unpaid: () => {
            if (alive.current) {
              setUnpaid(true);
              setSelection(undefined);
            }
          },
          unauthorized: () => {
            epoch.current++;
            actor.current = undefined;
            if (alive.current) {
              setActorId(undefined);
              setMethods(undefined);
              setSelection(undefined);
              setUnpaid(false);
            }
          },
        },
      ),
  );
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      epoch.current++;
    };
  }, []);
  useEffect(() => {
    if (!actorId) return;
    const request = ++epoch.current;
    let stopped = false;
    setFailure(false);
    void (async () => {
      try {
        const before = await bookingClient.getAccount();
        if (before.account.drtsPassengerId !== actorId) return;
        const response = await paymentClient.getMethods();
        const after = await bookingClient.getAccount();
        if (
          stopped ||
          request !== epoch.current ||
          actor.current !== actorId ||
          after.account.drtsPassengerId !== actorId
        )
          return;
        setMethods(response.methods);
        setSelection((current) => {
          if (
            current &&
            response.methods.some(
              (method) =>
                method.paymentMethodId === current.paymentMethodId &&
                !paymentMethodExpired(method),
            )
          )
            return current;
          const preferred = response.methods.find(
            (method) => method.isDefault && !paymentMethodExpired(method),
          );
          return preferred
            ? {
                paymentMethodId: preferred.paymentMethodId,
                label: passengerCardLabel(preferred),
              }
            : undefined;
        });
      } catch {
        if (!stopped && request === epoch.current) {
          setMethods(undefined);
          setSelection(undefined);
          setFailure(true);
        }
      }
    })();
    return () => {
      stopped = true;
    };
  }, [actorId, refresh, bookingClient, paymentClient]);
  const slot = unpaid ? (
    <UnpaidPaymentNotice />
  ) : methods ? (
    <PaymentMethodChoice
      methods={methods}
      selectedId={selection?.paymentMethodId}
      onSelect={(method) =>
        setSelection({
          paymentMethodId: method.paymentMethodId,
          label: passengerCardLabel(method),
        })
      }
    />
  ) : (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <AuthAlert kind="warn">{failure ? T.failed : T.loading}</AuthAlert>
      <P5Btn
        disabled={!failure}
        onClick={() => setRefresh((value) => value + 1)}
      >
        {T.retry}
      </P5Btn>
    </div>
  );
  const selectedMethod = methods?.find(
    (method) => method.paymentMethodId === selection?.paymentMethodId,
  );
  const displaySelection =
    selection && selectedMethod
      ? { ...selection, label: passengerCardLabel(selectedMethod, locale) }
      : selection;
  // The fees link, the unpaid notice and the 支付方式 picker all render inside
  // the booking screen's plan frame rather than above its header.
  return (
    <BookingScreen
      client={bookingClient}
      {...(!unpaid && displaySelection
        ? { paymentSelection: displaySelection }
        : {})}
      paymentSlot={slot}
      {...(unpaid ? { notice: <UnpaidPaymentNotice /> } : {})}
    />
  );
}
