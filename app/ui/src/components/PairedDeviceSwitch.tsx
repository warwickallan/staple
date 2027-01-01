import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { api } from "../api/client";
import { describeError } from "../api/errors";

type PairedDevice = { deviceId: string; name: string; lastSeenAt: string | null; revokedAt: string | null };

/** GH-409: switches off a phone, or a screen that saves answers, from the request that let it in. */
export function PairedDeviceSwitch({ deviceId }: { deviceId: string }) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const key = ["phone-device", deviceId];
  const path = `/phone/device/${encodeURIComponent(deviceId)}`;
  const device = useQuery({ queryKey: key, queryFn: () => api.get<PairedDevice>(path) });
  const off = useMutation({
    mutationFn: () => api.delete(path),
    onSuccess: () => {
      setAsking(false);
      // Read again, so it says what the server says and not what was pressed.
      return queryClient.invalidateQueries({ queryKey: key });
    },
  });

  if (device.isLoading) return null;
  if (!device.data) {
    return <p className="text-sm text-destructive">{describeError(device.error, { action: "check whether this is still on" }).body}</p>;
  }
  const { name, lastSeenAt, revokedAt } = device.data;
  if (revokedAt) return <p className="text-sm text-muted-foreground">{name} was switched off on {new Date(revokedAt).toLocaleString()}.</p>;
  return (
    <div className="space-y-2">
      <p className="text-sm">
        {name} is on. {lastSeenAt ? `Last used ${new Date(lastSeenAt).toLocaleString()}.` : "It hasn't been used yet."}
      </p>
      {off.error && <p className="text-sm text-destructive">{describeError(off.error, { action: "switch this off" }).body}</p>}
      {asking ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm">It stops working at once. To use it again, pair it again.</p>
          <Button size="sm" variant="destructive" onClick={() => off.mutate()} disabled={off.isPending}>
            {off.isPending ? "Switching off…" : "Yes, switch it off"}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setAsking(false)} disabled={off.isPending}>Keep it on</Button>
        </div>
      ) : (
        <Button size="sm" variant="outline" onClick={() => setAsking(true)}>Switch off</Button>
      )}
    </div>
  );
}
