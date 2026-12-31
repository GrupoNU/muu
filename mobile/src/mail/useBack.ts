import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { BackHandler } from "react-native";

/** Takes Android's back gesture while `active`, only with this screen in front. */
export function useBack(active: boolean, onBack: () => void): void {
  useFocusEffect(
    useCallback(() => {
      if (!active) return undefined;
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        onBack();
        return true;
      });
      return () => {
        subscription.remove();
      };
    }, [active, onBack]),
  );
}
