import Foundation
import FoundationModels

@main
struct PhysicsNoteAI {
    static func main() async {
        do {
            let input = FileHandle.standardInput.readDataToEndOfFile()
            guard
                let payload = try JSONSerialization.jsonObject(with: input) as? [String: Any],
                let transcript = payload["transcript"] as? String
            else {
                throw NSError(domain: "PhysicsNoteAI", code: 1, userInfo: [NSLocalizedDescriptionKey: "invalid input"])
            }

            let family = payload["family"] as? String ?? "unknown physics family"
            let maneuver = payload["maneuver"] as? String ?? "free flight"
            let flown = (payload["flownCandidates"] as? [String])?.joined(separator: ", ") ?? "unknown"
            let instructions = """
            You extract structured evidence from an expert FPV pilot's spoken notes during a blinded A/B physics experiment.
            Preserve uncertainty and the pilot's exact comparative meaning. Never guess hidden parameters or recommend parameter values.
            Candidate letters are labels only. A tie means no meaningful difference. Neither means both candidates are unacceptable.
            If the transcript does not establish a preference, return unclear. Keep observations short and grounded in the transcript.
            confidence measures how certain you are that the structured preference matches the transcript. It does not measure how large
            the physical difference was. strength separately records whether the pilot described the preference as slight or strong.
            Text under an A NOTES or B NOTES tag is an observation captured while that candidate was active, not automatically a vote for
            that candidate. Text under FINAL COMPARISON is the pilot's comparison or verdict and has priority when it resolves earlier notes.
            A bracketed aircraft id inside a candidate note identifies which drone model produced that observation; preserve meaningful
            model-specific differences and never treat an aircraft tag as a preference.
            Apply these rules before the examples:
            - If the pilot explicitly corrects an earlier statement and gives a resolved final choice, use the corrected final choice.
            - If competing preferences remain unresolved, or the pilot says they need another pass or are not sure, preference and strength
              must both be unclear and confidence must be 45 or lower.
            - Never infer strong from merely naming A or B. Use strong only when magnitude is explicit, such as much, definitely, or clearly.
            Return only valid compact JSON with keys preference, strength, confidence, summary, observations, and followUp.
            preference must be A, B, tie, neither, or unclear. confidence must be an integer from 0 through 100.
            strength must be slight, strong, or unclear. Use unclear for ties, neither, or when preference magnitude is not stated.
            observations must be an array of short strings. Do not use markdown fences.

            Confidence calibration examples (letters are arbitrary labels, not preferred directions):
            - "A is definitely better; much cleaner arrest." → preference A, strength strong, confidence 90-100.
            - "I slightly prefer B, but it is close." → preference B, strength slight, confidence 75-90. The preference is explicit even
              though its magnitude is small.
            - "Maybe A? I am not sure yet." → preference unclear, strength unclear, confidence 20-45.
            - "They feel the same; I cannot distinguish them." → preference tie, strength unclear, confidence 85-100.
            - "Both are wrong in different ways." → preference neither, strength unclear, confidence 80-95.
            - "A carries more speed, but I do not know which I prefer." → preference unclear, strength unclear, confidence 70-90 that no
              preference was established.
            - "A was better—actually maybe B; I need another pass." → preference unclear, strength unclear, confidence 20-45.
            - A sensory description with no comparison or decision → preference unclear, strength unclear, confidence 70-95 that the note
              does not establish a preference.
            """
            let session = LanguageModelSession(instructions: instructions)
            let prompt = """
            Experiment family: \(family)
            Prescribed maneuver: \(maneuver)
            Candidates flown: \(flown)

            Pilot transcript:
            \(transcript)
            """
            let response = try await session.respond(to: prompt)
            let text = response.content
            guard let first = text.firstIndex(of: "{"), let last = text.lastIndex(of: "}") else {
                throw NSError(domain: "PhysicsNoteAI", code: 2, userInfo: [NSLocalizedDescriptionKey: "model returned no JSON"])
            }
            let jsonText = String(text[first...last])
            let decoded = try JSONSerialization.jsonObject(with: Data(jsonText.utf8))
            guard var output = decoded as? [String: Any] else {
                throw NSError(domain: "PhysicsNoteAI", code: 3, userInfo: [NSLocalizedDescriptionKey: "model returned invalid JSON"])
            }
            let allowed = ["A", "B", "tie", "neither", "unclear"]
            if !allowed.contains(output["preference"] as? String ?? "") { output["preference"] = "unclear" }
            let strengths = ["slight", "strong", "unclear"]
            if !strengths.contains(output["strength"] as? String ?? "") { output["strength"] = "unclear" }
            output["confidence"] = max(0, min(100, output["confidence"] as? Int ?? 0))
            let normalizedTranscript = transcript.lowercased()
            let unresolvedMarkers = [
                "need another pass", "needs another pass", "one more pass", "not sure", "unsure",
                "can't decide", "cannot decide", "undecided", "don't know which", "do not know which"
            ]
            if unresolvedMarkers.contains(where: normalizedTranscript.contains) {
                output["preference"] = "unclear"
                output["strength"] = "unclear"
                output["confidence"] = min(45, output["confidence"] as? Int ?? 0)
            }
            let explicitStrongMarkers = [
                "much better", "far better", "way better", "definitely better", "clearly better",
                "strongly prefer", "strong preference"
            ]
            if output["strength"] as? String == "strong"
                && !explicitStrongMarkers.contains(where: normalizedTranscript.contains) {
                output["strength"] = "unclear"
            }
            if ["tie", "neither", "unclear"].contains(output["preference"] as? String ?? "") {
                output["strength"] = "unclear"
            }
            if !(output["observations"] is [String]) { output["observations"] = [] }
            if !(output["summary"] is String) { output["summary"] = "The note could not be summarized reliably." }
            if !(output["followUp"] is String) { output["followUp"] = "" }
            let encoded = try JSONSerialization.data(withJSONObject: output)
            FileHandle.standardOutput.write(encoded)
        } catch {
            let message = String(describing: error)
            let encoded = try? JSONSerialization.data(withJSONObject: ["error": message])
            if let encoded { FileHandle.standardError.write(encoded) }
            exit(1)
        }
    }
}
