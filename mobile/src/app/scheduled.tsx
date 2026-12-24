import { useStrings } from "../i18n/useStrings";
import { Banner } from "../mail/notices";
import { Screen } from "../ui/Screen";

/** A shell: the list of scheduled messages is part of epic M9. */
export default function ScheduledScreen() {
  const { t } = useStrings();
  return (
    <Screen title={t("schedule.viewName")}>
      <Banner icon="schedule_send" title={t("phone.sample")} body={t("phone.scheduledSample")} />
    </Screen>
  );
}
