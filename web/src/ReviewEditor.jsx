import React from "react";
import StatelessAnalysisReview from "./pipelines/stateless/statelessAnalysisReview.jsx";

// Generic review editor shell.
// For now it only dispatches to the stateless analysis review component; future
// transformation types can register their own review component here.
export default function ReviewEditor(props) {
  return <StatelessAnalysisReview {...props} />;
}
