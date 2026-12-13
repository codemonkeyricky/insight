(class_definition name: (identifier) @def.type.name) @def.type
(function_definition name: (identifier) @def.function.name) @def.function
(class_definition superclasses: (argument_list (identifier) @ref.base))
(class_definition superclasses: (argument_list (attribute) @ref.base))
(class_definition superclasses: (argument_list (subscript) @ref.base))
