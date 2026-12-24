/** STEP（ISO 10303-21 / AP242 / AP214 / AP203）加载器入口。 */
export {
    STEPLoader,
    default,
    type StepLoadOptions,
    type StepTessellationOptions,
    type StepAnnotationRecord,
    type StepMetadata,
    type StepUnitRecord,
    type StepStyleAssignmentRecord,
    type StepLimitationRecord,
    type StepOccurrenceRecord
} from "./step-loader.js";
export {
    verifyStepSignatures,
    inspectStepSignatures,
    parseTrustedCertificates,
    type StepSignatureVerificationOptions,
    type StepSignatureVerificationRecord,
    type StepSignatureSignerRecord
} from "./signatures.js";
export {
    resolveStepExternalResources,
    resolveStepExternalResourcesSync,
    type StepExternalResolverOptions,
    type StepExternalResourcePolicy
} from "./external-resources.js";
export {
    repairStepMesh,
    stepMeshBoolean,
    mergeStepMeshes,
    type StepTopologyOptions,
    type StepTopologyStats,
    type StepBooleanOperation,
    type StepBooleanOperand,
    type StepBooleanOperandSpec
} from "./brep-topology.js";
export {
    parsePart21,
    StepDocument,
    StepError,
    StepSyntaxError,
    DEFAULT_STEP_LIMITS,
    resolveStepLimits,
    isStepRef,
    isStepValueRef,
    isStepConstantRef,
    isStepResource,
    isStepEnum,
    isStepTyped,
    isOmitted,
    isDerived,
    stepBoolean,
    stepNumber,
    type StepParseLimits,
    type StepValue,
    type StepRef,
    type StepValueRef,
    type StepConstantRef,
    type StepResource,
    type StepEnum,
    type StepTyped,
    type StepOmitted,
    type StepDerived,
    type StepBinary,
    type StepAnchor,
    type StepReference,
    type StepComplexPart,
    type StepHeaderEntity,
    type StepEntity,
    type StepRawSignature,
    type StepExternalResourceRecord,
    type StepExternalFileRecord
} from "./part21.js";
