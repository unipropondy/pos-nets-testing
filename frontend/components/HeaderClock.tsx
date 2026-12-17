import React, { useEffect, useState } from "react";
import { StyleProp, Text, TextStyle } from "react-native";

interface HeaderClockProps {
  style?: StyleProp<TextStyle>;
  formatTime?: (date: Date) => string;
}

const defaultFormatTime = (now: Date): string =>
  now.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });

export const HeaderClock: React.FC<HeaderClockProps> = React.memo(
  ({ style, formatTime }) => {
    const [now, setNow] = useState<Date>(() => new Date());

    useEffect(() => {
      const interval = setInterval(() => {
        setNow(new Date());
      }, 1000);
      return () => clearInterval(interval);
    }, []);

    const formatted = formatTime ? formatTime(now) : defaultFormatTime(now);
    return <Text style={style}>{formatted}</Text>;
  },
);

export default HeaderClock;
