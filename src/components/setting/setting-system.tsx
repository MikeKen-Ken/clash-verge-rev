import { Box } from "@mui/material";
import React from "react";

import SettingClash from "./setting-clash";
import SettingVergeAdvanced from "./setting-verge-advanced";
import SettingVergeBasic from "./setting-verge-basic";

interface Props {
  onError?: (err: Error) => void;
}

const SettingSystem = ({ onError }: Props) => {
  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 0.5 }}>
      <SettingClash onError={onError ?? (() => {})} />
      <SettingVergeBasic onError={onError} />
      <SettingVergeAdvanced onError={onError} />
    </Box>
  );
};

export default SettingSystem;
