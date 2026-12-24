import { useRouter } from "expo-router";

import { AddAccount } from "../../accounts/AddAccount";

export default function AddAccountScreen() {
  const router = useRouter();
  return (
    <AddAccount
      onClose={() => {
        router.back();
      }}
      onDone={() => {
        router.dismissAll();
      }}
    />
  );
}
